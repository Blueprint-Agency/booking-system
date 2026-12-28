#!/usr/bin/env node
/**
 * `make preflight`: what CI will say about this checkout, asked here first.
 *
 *     make preflight                 what changed since origin/staging
 *     make preflight ALL=1           every app, changed or not
 *     make preflight JOURNEYS=1      and the browser journeys
 *
 * Optional: CI runs all of it again on the pull request, and nothing waits for
 * this. It is for finding out in minutes, without a push, and it needs Docker
 * and nothing else running.
 *
 * The backend suite runs in slices side by side, each on a Postgres of its own,
 * as CI's do. Those are throwaway containers in memory, removed at the end, so
 * no database on this machine is read or written.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { cpSync, createWriteStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const run = promisify(execFile)
const major = version => Number(String(version).replace(/^v/, '').split('.')[0])

/** Which apps to check for these changed paths. A change to CI itself can break any of them. */
export function appsTouched(paths) {
  const ci = paths.some(p => p.startsWith('.github/workflows/'))
  return ['be', 'fe-client', 'fe-portal'].filter(app => ci || paths.some(p => p.startsWith(`${app}/`)))
}

/** How many slices of the backend suite run at once: CI has six, a laptop as many as leave it usable. */
export const sliceCount = cores => Math.min(6, Math.max(2, Math.floor(cores / 4)))

/**
 * The packages installed at another version than the lockfile's, or not at all.
 * A checkout that pulled a new lockfile and never installed it tests the old
 * packages, and CI the new ones.
 */
export function stalePackages(lock, installed) {
  const have = installed?.packages ?? {}
  return Object.entries(lock.packages ?? {})
    .filter(([path, wanted]) => path && !wanted.optional && !wanted.devOptional && !wanted.peer && !wanted.link && have[path]?.version !== wanted.version)
    .map(([path]) => path.replace(/^node_modules\//, ''))
}

/** The folder holding the Node `wanted` names, among the versions nvm has installed, or null. */
export function installedNode(wanted, versions) {
  const matching = versions.filter(v => /^v\d+\.\d+\.\d+$/.test(v) && major(v) === wanted)
  const parts = v => v.slice(1).split('.').map(Number)
  matching.sort((a, b) => parts(b)[1] - parts(a)[1] || parts(b)[2] - parts(a)[2])
  return matching[0] ?? null
}

/** The environment every step runs in: CI's Node first on the path, if this machine has it. */
function environment() {
  const wanted = major(readFileSync(join(REPO, '.nvmrc'), 'utf8').trim())
  if (major(process.version) === wanted) return { env: { ...process.env }, node: process.version }
  const windows = process.platform === 'win32'
  const nvm = windows ? process.env.NVM_HOME : join(process.env.NVM_DIR ?? join(homedir(), '.nvm'), 'versions', 'node')
  const found = nvm && existsSync(nvm) ? installedNode(wanted, readdirSync(nvm)) : null
  if (!found) throw new Error(`this is Node ${process.version}, and CI runs Node ${wanted}: install it first (nvm install ${wanted})`)
  const env = { ...process.env }
  // Windows spells it `Path`, and a second spelling beside it is ignored.
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
  env[key] = [windows ? join(nvm, found) : join(nvm, found, 'bin'), env[key]].join(delimiter)
  return { env, node: found }
}

function changedPaths() {
  const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean)
  const [base] = git('merge-base', 'HEAD', 'origin/staging')
  return [...git('diff', '--name-only', base), ...git('ls-files', '--others', '--exclude-standard')]
}

const containers = []

/** A Postgres in memory, empty, on a port of its own. Resolves to its owner URL. */
async function throwawayPostgres(name) {
  const container = `preflight-${process.pid}-${name}`
  containers.push(container)
  await run('docker', [
    'run', '-d', '--rm', '--name', container, '-p', '127.0.0.1::5432',
    '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_PASSWORD=postgres',
    // CI's image and settings (.github/workflows/deploy-be.yml).
    'postgres:16', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off',
  ])
  const { stdout } = await run('docker', ['port', container, '5432'])
  // Over TCP: the server the image runs while setting itself up answers on its socket alone.
  for (let i = 0; ; i++) {
    const up = await run('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-q']).then(() => true, () => false)
    if (up) break
    if (i === 60) throw new Error(`${container} never became ready`)
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return `postgres://postgres:postgres@127.0.0.1:${stdout.trim().split('\n')[0].split(':').at(-1)}`
}

const removeContainers = () => {
  if (containers.length) execFileSync('docker', ['rm', '-fv', ...containers.splice(0)], { stdio: 'ignore' })
}

const results = []

/** Run one command, its output in a file, and say how it went. */
function step(logs, name, command, { cwd = REPO, env, passes = () => true } = {}) {
  const started = Date.now()
  const log = join(logs, `${name.replace(/[^a-z0-9]+/gi, '-')}.log`)
  return new Promise(resolve => {
    const out = createWriteStream(log)
    // One string and a shell, as `npm` and `npx` are scripts on Windows. No part of it is anybody's input.
    const child = spawn(command, { cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.pipe(out, { end: false })
    child.stderr.pipe(out, { end: false })
    child.on('close', code => {
      out.end(() => {
        const ok = code === 0 && passes(readFileSync(log, 'utf8'))
        results.push({ name, ok, log })
        console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}  (${Math.round((Date.now() - started) / 1000)}s)`)
        resolve(ok)
      })
    })
  })
}

/** The lines of a failed step's log worth reading first. */
export function excerpt(text) {
  const lines = text.split('\n')
  const failed = lines.flatMap((line, i) => (/^\s*not ok |^\s*✖ |error TS\d+|::error/.test(line) ? lines.slice(i, i + 14) : []))
  return (failed.length ? failed : lines).slice(failed.length ? 0 : -25, failed.length ? 60 : undefined).join('\n')
}

async function journeys(logs, env) {
  const url = await throwawayPostgres('journeys')
  // The values CI gives them (.github/workflows/e2e-local.yml).
  const stack = {
    ...env,
    CI: 'true',
    E2E_STACK: 'local',
    DATABASE_URL: `${url}/postgres`,
    DB_APP_PASSWORD: 'booking_app_e2e',
    DATABASE_APP_URL: `${url.replace('postgres:postgres@', 'booking_app:booking_app_e2e@')}/postgres`,
    APP_ENV: 'development',
    IMPERSONATION_SECRET: 'e2e-local-impersonation-secret-not-a-secret',
    BETTER_AUTH_SECRET: 'e2e-local-better-auth-secret-not-a-secret',
    BETTER_AUTH_URL: 'http://localhost:4000',
    FRONTEND_URLS: 'http://*.localhost:3000,http://*.portal.localhost:3001',
    RESEND_API_KEY: 're_e2e_local_unused',
    NEXT_PUBLIC_API_URL: 'http://localhost:4000/api/v1',
  }
  const migrated = await step(logs, 'journeys: database', 'npm run db:migrate', { cwd: join(REPO, 'be'), env: stack })
  if (migrated) await step(logs, 'journeys', 'npx playwright test', { cwd: join(REPO, 'e2e'), env: stack })
}

async function main() {
  const started = Date.now()
  const withJourneys = process.argv.includes('--journeys')
  const { env, node } = environment()
  const everything = process.argv.includes('--all')
  // The journeys run on both frontends' builds and the backend.
  const apps = everything ? ['be', 'fe-client', 'fe-portal'] : appsTouched(changedPaths())
  const builds = withJourneys ? ['fe-client', 'fe-portal'] : apps.filter(app => app !== 'be')
  const needed = [...new Set([...apps, ...builds, ...(withJourneys ? ['be', 'e2e'] : [])])]

  for (const app of needed) {
    const read = path => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null)
    const stale = stalePackages(read(join(REPO, app, 'package-lock.json')), read(join(REPO, app, 'node_modules', '.package-lock.json')))
    if (stale.length) {
      throw new Error(`${app}/node_modules is not what its lockfile says (${stale.slice(0, 3).join(', ')}${stale.length > 3 ? `, ${stale.length} in all` : ''}): run \`npm ci\` in ${app}/`)
    }
  }
  if (apps.includes('be') || withJourneys) {
    await run('docker', ['info']).catch(() => {
      throw new Error('Docker is not running, and the backend tests need it for their databases')
    })
  }

  const logs = mkdtempSync(join(tmpdir(), 'preflight-'))
  console.log(`preflight: ${apps.join(', ') || 'no app changed'}, on Node ${node}\n`)
  const here = { env }
  const at = app => ({ cwd: join(REPO, app), env })

  const quick = [
    step(logs, 'error catalogues match', 'node scripts/check-error-codes.mjs', here),
    step(logs, 'migrations only add', 'node scripts/check-migrations.mjs', here),
    step(logs, 'scenario inventory', 'node scripts/check-scenarios.mjs', here),
    step(logs, 'repo scripts', 'node --test "scripts/*.test.mjs" ".claude/hooks/*.test.mjs"', here),
  ]
  for (const app of apps) quick.push(step(logs, `${app}: types`, 'npx tsc --noEmit', at(app)))
  for (const app of apps) if (app !== 'be') quick.push(step(logs, `${app}: tests`, 'npm run -s check', at(app)))
  if (apps.includes('be')) {
    // Against a copy: `generate` writes a migration when it finds one missing.
    const copy = join(logs, 'migrations')
    cpSync(join(REPO, 'be/src/db/migrations'), copy, { recursive: true })
    const out = relative(join(REPO, 'be'), copy).replaceAll('\\', '/')
    quick.push(
      step(logs, 'be: schema matches the migrations', `npx drizzle-kit generate --dialect=postgresql --schema=./src/db/schema/index.ts --out="${out}"`, {
        ...at('be'),
        passes: text => text.includes('No schema changes, nothing to migrate'),
      }),
    )
  }
  const quickPassed = (await Promise.all(quick)).every(Boolean)

  // Nothing slow is worth waiting for when something quick already failed.
  if (quickPassed) {
    if (apps.includes('be')) {
      const total = sliceCount(availableParallelism())
      await Promise.all(
        Array.from({ length: total }, async (_, i) => {
          const url = `${await throwawayPostgres(i + 1)}/reservetoday-test-preflight`
          await step(logs, `be: tests ${i + 1}/${total}`, 'npm run -s check -- --test-reporter=tap', {
            cwd: join(REPO, 'be'),
            env: { ...env, TEST_DATABASE_URL: url, SHARD: `${i + 1}/${total}` },
            passes: text => /^# skipped 0$/m.test(text),
          })
        }),
      )
    }
    // After the suite, whose timed tests want the machine to themselves.
    const api = { NEXT_PUBLIC_API_URL: 'http://localhost:4000/api/v1' }
    const built = await Promise.all(builds.map(app => step(logs, `${app}: build`, 'npm run build', { cwd: join(REPO, app), env: { ...env, ...api } })))
    if (withJourneys && built.every(Boolean)) await journeys(logs, env)
  }

  const failed = results.filter(r => !r.ok)
  const minutes = ((Date.now() - started) / 60_000).toFixed(1)
  for (const { name, log } of failed) console.log(`\n── ${name} ── ${log}\n${excerpt(readFileSync(log, 'utf8'))}`)
  if (failed.length) {
    console.log(`\npreflight: ${failed.length} of ${results.length} failed, in ${minutes} min${quickPassed ? '' : '. The slow checks were not run.'}`)
    return 1
  }
  rmSync(logs, { recursive: true, force: true })
  console.log(`\npreflight: all ${results.length} passed, in ${minutes} min${withJourneys ? '' : '. The browser journeys were not run (JOURNEYS=1); CI runs them.'}`)
  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      removeContainers()
      process.exit(130)
    })
  }
  let code = 1
  try {
    code = await main()
  } catch (err) {
    console.error(`preflight: ${err.message}`)
  } finally {
    removeContainers()
  }
  process.exit(code)
}
