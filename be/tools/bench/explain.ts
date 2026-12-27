/**
 * EXPLAIN (ANALYZE, BUFFERS) for every read a `run.ts counts` file recorded.
 *
 *   npx tsx tools/bench/explain.ts <counts.json> <out.json> [scenario words]
 *
 * As the app's own kind of role with `app.tenant_id` set, because Row-Level
 * Security adds a condition to every table and can change the plan. Buffers are
 * the number to compare: pages touched do not depend on what else is running.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import postgres from 'postgres'
import { benchDatabaseUrl, LARGE, withBenchLogin } from './config'
import type { Statement } from './server'

type Plan = {
  'Node Type': string
  'Relation Name'?: string
  'Index Name'?: string
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Shared Hit Blocks': number
  'Shared Read Blocks': number
  Plans?: Plan[]
}

/** The scans that throw away the most rows: where an index is missing or unused. */
function wasteful(plan: Plan): string[] {
  const own = (plan['Rows Removed by Filter'] ?? 0) * plan['Actual Loops']
  const here =
    own > 500
      ? [`${plan['Node Type']} ${plan['Relation Name'] ?? ''} ${plan['Index Name'] ?? ''}: discards ${own} rows, keeps ${plan['Actual Rows'] * plan['Actual Loops']}`]
      : []
  return [...here, ...(plan.Plans ?? []).flatMap(wasteful)]
}

async function main() {
  const [input, output, words] = process.argv.slice(2)
  const client = postgres(benchDatabaseUrl('app'), { max: 1 })
  const scenarios = JSON.parse(readFileSync(input!, 'utf8')) as Array<{ name: string; statements: Statement[] }>
  const results = []
  try {
    for (const { name, statements } of scenarios) {
      if (words && !words.split(',').some(word => name.includes(word))) continue
      const seen = new Map<string, { sql: string; times: number; buffers: number; planMs: number; runMs: number; wasteful: string[]; plan: Plan }>()
      for (const q of statements) {
        if (!/^\s*(select|with)\b/i.test(q.sql) || q.sql.includes('set_config')) continue
        const known = seen.get(q.sql)
        if (known) {
          known.times++
          continue
        }
        const [explained] = await client.begin(async tx => {
          await tx`select set_config('app.tenant_id', ${LARGE.id}, true)`
          return tx.unsafe(`explain (analyze, buffers, format json) ${q.sql}`, q.params as never[])
        })
        const [{ Plan: plan, ...timing }] = explained!['QUERY PLAN'] as [{ Plan: Plan; 'Planning Time': number; 'Execution Time': number }]
        seen.set(q.sql, {
          sql: q.sql,
          times: 1,
          buffers: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'],
          planMs: timing['Planning Time'],
          runMs: timing['Execution Time'],
          wasteful: wasteful(plan),
          plan,
        })
      }
      const queries = [...seen.values()].sort((a, b) => b.buffers * b.times - a.buffers * a.times)
      results.push({ name, queries })
      const sum = (pick: (q: (typeof queries)[number]) => number) => queries.reduce((total, q) => total + pick(q) * q.times, 0)
      console.log(`${name}: ${sum(q => q.buffers)} buffers, plan ${sum(q => q.planMs).toFixed(1)} ms, run ${sum(q => q.runMs).toFixed(1)} ms`)
      for (const q of queries.filter(q => q.buffers * q.times > 300 || q.wasteful.length)) {
        console.log(
          `   ${q.buffers} buffers x${q.times}, plan ${q.planMs.toFixed(1)}, run ${q.runMs.toFixed(1)} ms: ` +
            q.sql.replace(/\$\d+(, \$\d+)+/g, '$…').replace(/\s+/g, ' ').slice(0, 260),
        )
        for (const line of q.wasteful) console.log(`        ${line}`)
      }
    }
    writeFileSync(output!, JSON.stringify(results, null, 1))
  } finally {
    await client.end()
  }
}

withBenchLogin(main).catch(err => {
  console.error(err)
  process.exitCode = 1
})
