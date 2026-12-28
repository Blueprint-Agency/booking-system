import { totp } from './totp'

/**
 * A super portal operator signing in, for whatever needs one signed in: the
 * harness, and the verify-booking-system stack. Every step is the request the
 * portal makes, so a first sign-in is a real enrolment: password, the code
 * mailed to them, the authenticator's key, and its first code.
 */

type Post = (path: string, body: unknown, headers?: Record<string, string>) => Promise<Response>

export type SignedInOperator = {
  token: string
  /** Their authenticator's key, to sign in with again. Null when the portal does not admit them, so there is none. */
  key: string | null
}

/** The six digits in the last mail to this address. */
export function mailedCode(mail: ReadonlyArray<{ to: string; html: string }>, email: string): string {
  const code = mail.filter(m => m.to === email).at(-1)?.html.match(/>(\d{6})</)?.[1]
  if (!code) throw new Error(`no code was mailed to ${email}`)
  return code
}

export async function signInOperator(input: {
  post: Post
  mail: ReadonlyArray<{ to: string; html: string }>
  email: string
  password: string
  /** From an earlier sign-in; without it this has to be their first. */
  key?: string | null
}): Promise<SignedInOperator> {
  const { post, mail, email, password } = input
  const ok = async (res: Response, step: string): Promise<Response> => {
    if (res.status === 200) return res
    throw new Error(`operator sign-in for ${email}: ${step} failed (${res.status}): ${await res.text()}`)
  }
  const tokenIn = (res: Response, step: string): string => {
    const token = res.headers.get('set-auth-token')
    if (!token) throw new Error(`operator sign-in for ${email}: ${step} gave no session`)
    return token
  }

  const signedIn = await ok(await post('/api/v1/auth/platform/sign-in/email', { email, password }), 'the password')
  const challenge = signedIn.headers.get('set-two-factor-challenge')
  if (challenge) {
    if (!input.key) throw new Error(`operator sign-in for ${email}: they have an authenticator and its key was not given`)
    const verified = await post(
      '/api/v1/auth/platform/two-factor/verify-totp',
      { code: totp(input.key) },
      { 'X-Two-Factor-Challenge': challenge },
    )
    return { token: tokenIn(await ok(verified, 'the authenticator'), 'the authenticator'), key: input.key }
  }

  const token = tokenIn(signedIn, 'the password')
  const setup = (path: string, body: unknown = {}) =>
    post(`/api/v1/platform/two-factor/setup${path}`, body, { Authorization: `Bearer ${token}` })
  const asked = await setup('/email-code')
  // Not on PLATFORM_ADMIN_EMAIL: the portal knows nothing of them, set-up included.
  if (asked.status === 404) return { token, key: null }
  await ok(asked, 'asking for a code')
  await ok(await setup('/email-code/confirm', { code: mailedCode(mail, email) }), 'the mailed code')
  const { key } = (await (await ok(await setup('/authenticator'), 'the key')).json()) as { key: string }
  await ok(await setup('/authenticator/confirm', { code: totp(key) }), 'the first code')
  return { token, key }
}
