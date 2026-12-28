import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appsTouched, excerpt, installedNode, sliceCount, stalePackages } from './preflight.mjs'

test('only the apps a change touches are checked, and all of them when CI itself changed', () => {
  assert.deepEqual(appsTouched(['be/src/app.ts', 'docs/md/prd.md']), ['be'])
  assert.deepEqual(appsTouched(['docs/md/prd.md', 'be-notes.md']), [])
  assert.deepEqual(appsTouched(['fe-portal/src/a.ts', 'fe-client/src/b.ts']), ['fe-client', 'fe-portal'])
  assert.deepEqual(appsTouched(['.github/workflows/deploy-be.yml']), ['be', 'fe-client', 'fe-portal'])
})

test('as many slices as the machine can take, and never more than CI has', () => {
  assert.deepEqual([2, 8, 12, 16, 64].map(sliceCount), [2, 2, 3, 4, 6])
})

test('a package missing or at another version is stale; one this machine does not need is not', () => {
  const lock = {
    packages: {
      '': { version: '1.0.0' },
      'node_modules/hono': { version: '4.13.28' },
      'node_modules/zod': { version: '4.0.0' },
      'node_modules/pg': { version: '1.0.0' },
      'node_modules/linux-only': { version: '1.0.0', optional: true },
    },
  }
  const installed = { packages: { 'node_modules/hono': { version: '4.13.28' }, 'node_modules/zod': { version: '3.0.0' } } }
  assert.deepEqual(stalePackages(lock, installed), ['zod', 'pg'])
  assert.deepEqual(stalePackages(lock, null), ['hono', 'zod', 'pg'])
})

test('the newest installed Node of the major CI runs', () => {
  assert.equal(installedNode(22, ['v20.1.0', 'v22.9.1', 'v22.23.3', 'v22.23.10', 'v23.11.1', 'nvm.exe']), 'v22.23.10')
  assert.equal(installedNode(22, ['v20.1.0']), null)
})

test('a failed log is shown from its failures, or its end when it names none', () => {
  assert.match(excerpt('ok 1 - fine\nnot ok 2 - broken\n  why: because\n'), /^not ok 2 - broken\n {2}why: because/)
  assert.equal(excerpt(Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')).split('\n')[0], 'line 15')
})
