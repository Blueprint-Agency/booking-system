import { money, normaliseOptionName } from './values'

/**
 * What was sold and given back for a workshop that does not come across, so a
 * retreat nobody decided about is never passed over because Mindbody's holdings
 * no longer show it: once every place is returned, only the sales remember it.
 */

export type WorkshopMoney = {
  /** The pricing options, as the sales write them. */
  options: string[]
  lines: number
  /** Dollars taken, and dollars given back (positive). */
  sold: number
  returned: number
}

export const describeMoney = (m: WorkshopMoney) =>
  `${m.lines} sale line(s) of "${m.options.join('", "')}", ${money(m.sold)} sold and ${money(m.returned)} returned`

/** Words any workshop has in its name, which say nothing of which one it is. */
const GENERIC = /^(yoga|retreat|workshop|ws|course|training|teacher|international|the|with|of|and|in|for|by|day|days|hour|hours|night|nights|session|sessions|sharing|twin|single|room)$/

const words = (s: string) => (s.normalize('NFKC').toLowerCase().match(/\p{L}+/gu) ?? []).filter(w => w.length > 1)

/**
 * The sales of `options`, and of any other option named after the category: one
 * whose name has every word that tells the category apart (at least one). An
 * option in `taken` is some other package's or workshop's, whatever its name.
 */
export function moneyAgainst(
  category: string,
  options: Set<string>,
  sales: { description: string; total: number }[],
  taken: Set<string>,
): WorkshopMoney {
  const own = words(category).filter(w => !GENERIC.test(w))
  const named = (description: string) => {
    const has = new Set(words(description))
    return own.length > 0 && own.every(w => has.has(w))
  }
  const against: WorkshopMoney = { options: [], lines: 0, sold: 0, returned: 0 }
  const names = new Map<string, string>()
  for (const s of sales) {
    const option = normaliseOptionName(s.description)
    if (!options.has(option) && (taken.has(option) || !named(s.description))) continue
    names.set(option, names.get(option) ?? s.description)
    against.lines++
    if (s.total < 0) against.returned -= s.total
    else against.sold += s.total
  }
  against.options = [...names.values()].sort()
  return against
}
