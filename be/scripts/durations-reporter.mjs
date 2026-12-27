/**
 * A `node --test` reporter that writes what each slow test file took, in
 * milliseconds, as the JSON `check.mjs` balances the shards with
 * (`DURATIONS`). On a whole run in `be/`:
 *
 *   npm run check -- --test-reporter=dot --test-reporter-destination=stdout \
 *     --test-reporter=./scripts/durations-reporter.mjs \
 *     --test-reporter-destination=test-durations.new.json \
 *     && mv test-durations.new.json scripts/test-durations.json
 *
 * Not straight onto the recorded file: Node empties the destination as the run
 * starts, and `check.test.mjs` reads the recorded one during it.
 */
import { relative } from 'node:path'

/** Shorter files are left out: there are hundreds, and they even out on their own. */
const SLOW_MS = 3000

export default async function* durations(source) {
  const took = {}
  for await (const { type, data } of source) {
    // A top-level test or `describe` holds the time of everything inside it.
    if ((type !== 'test:pass' && type !== 'test:fail') || data.nesting !== 0 || !data.file) continue
    const file = relative(process.cwd(), data.file).replaceAll('\\', '/')
    took[file] = (took[file] ?? 0) + data.details.duration_ms
  }
  const slow = Object.keys(took).filter(f => took[f] >= SLOW_MS).sort()
  yield `${JSON.stringify(Object.fromEntries(slow.map(f => [f, Math.round(took[f])])), null, 2)}\n`
}
