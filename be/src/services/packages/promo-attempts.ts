/**
 * How many Promo Codes a member may get wrong in a day. Only refusals count, so
 * a code that works costs nothing, on the review page or at checkout.
 *
 * Counted in memory, as the request budgets are (middleware/rate-limit.ts): one
 * process serves every studio, and a restart forgiving the count is no matter.
 */
import { AppError } from '../../shared/errors'

/** More typing slips than a real member makes in a day, and far too few to come upon a code by trying. */
export const WRONG_CODES_PER_DAY = 20
const DAY_MS = 24 * 60 * 60_000
/** How many members are remembered at once, about 2 MB. One more takes the place of the longest remembered. */
export const MOST_MEMBERS = 20_000

export function wrongCodeCounter(options: { mostMembers?: number; now?: () => number } = {}) {
  const { mostMembers = MOST_MEMBERS, now = Date.now } = options
  // In the order the days began, so the first is always the oldest.
  const days = new Map<string, { wrong: number; endsAt: number }>()
  const today = (member: string) => {
    const day = days.get(member)
    return day && now() < day.endsAt ? day : undefined
  }
  return {
    size: () => days.size,
    spent: (member: string): boolean => (today(member)?.wrong ?? 0) >= WRONG_CODES_PER_DAY,
    wrong(member: string): void {
      const day = today(member)
      if (day) {
        day.wrong++
        return
      }
      days.delete(member)
      if (days.size >= mostMembers) days.delete(days.keys().next().value!)
      days.set(member, { wrong: 1, endsAt: now() + DAY_MS })
    },
  }
}

const counter = wrongCodeCounter()

/** Run one try of a code, counting it when the code is refused. 429 once the member's day is spent, right code or wrong. */
export async function countingWrongCodes<T>(
  who: { tenantId: string; clientId: string },
  attempt: () => Promise<T>,
): Promise<T> {
  const member = `${who.tenantId}:${who.clientId}`
  if (counter.spent(member)) {
    throw new AppError(429, 'too_many_requests', {
      message: 'Too many promo codes that did not work. Try again tomorrow, or ask the studio for the code.',
    })
  }
  try {
    return await attempt()
  } catch (err) {
    if (err instanceof AppError && err.code === 'promo_code_invalid') counter.wrong(member)
    throw err
  }
}
