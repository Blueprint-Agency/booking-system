/**
 * Names recently found to be nobody's, so asking again costs no query.
 *
 * Any hostname under the platform's domain can be asked about, by anyone, and
 * each new name was a query. The memory is short, so a row written by hand shows
 * up within seconds, and it is dropped whenever this process writes a studio
 * (`forgetCachedTenants`), so one just created or renamed resolves at once. It
 * holds only so many names, the oldest forgotten first.
 */
const REMEMBERED_MS = 10_000
const MOST_NAMES = 10_000
/** A slug is one DNS label, and none is longer: a longer name is nobody's, and is not kept. */
const LONGEST_LABEL = 63

export function createMisses(options: { rememberedMs?: number; most?: number; now?: () => number } = {}) {
  const { rememberedMs = REMEMBERED_MS, most = MOST_NAMES, now = Date.now } = options
  const missedAt = new Map<string, number>()
  let written = 0
  return {
    /**
     * `look` for the name, unless it was looked for and not found a moment ago.
     * A miss is not remembered when a studio was written while it was looked
     * for: it may be that studio.
     */
    async find<T>(slug: string, look: () => Promise<T | null>): Promise<T | null> {
      if (slug.length > LONGEST_LABEL) return null
      const at = missedAt.get(slug)
      if (at !== undefined && now() - at < rememberedMs) return null
      missedAt.delete(slug)

      const before = written
      const found = await look()
      if (found === null && written === before) {
        if (missedAt.size >= most) missedAt.delete(missedAt.keys().next().value!)
        missedAt.set(slug, now())
      }
      return found
    },
    /** Studios were written: any name may be somebody's now. */
    clear(): void {
      written++
      missedAt.clear()
    },
    size: () => missedAt.size,
  }
}

/** Names no studio answers on, and names no renamed studio left behind. */
export const unknownSlugs = createMisses()
export const neverFormerSlugs = createMisses()
