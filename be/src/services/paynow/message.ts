/**
 * The WhatsApp message a member sends once they have paid by PayNow, and the
 * number it goes to. Pure: no database.
 */
import { BadRequestError } from '../../shared/errors'

/** What a studio's message says until it writes its own. */
export const DEFAULT_WHATSAPP_MESSAGE =
  "Hi! I've paid {price} by PayNow for {package}. My name is {name}. Please confirm my payment."

const MESSAGE_MAX = 500

/**
 * Digits only, country code first: WhatsApp's own link format. Null when
 * blank. Ten digits at least, so a local number typed without its country code
 * is refused here rather than opening a chat with a stranger.
 */
export function cleanWhatsappNumber(input: string | null | undefined): string | null {
  const text = input?.trim() ?? ''
  if (!text) return null
  const digits = text.replace(/\D/g, '')
  if (!/^[+\d\s()-]+$/.test(text) || !/^[1-9]\d{9,14}$/.test(digits)) {
    throw new BadRequestError('invalid_request', {
      message: 'Enter the full WhatsApp number with its country code, like +65 8000 0000.',
    })
  }
  return digits
}

/** The message as it is stored: null for blank, and for the default wording left as it was. */
export function cleanMessage(input: string | null | undefined): string | null {
  const text = input?.replace(/\r\n?/g, '\n').trim() ?? ''
  if (!text || text === DEFAULT_WHATSAPP_MESSAGE) return null
  if (text.length > MESSAGE_MAX) {
    throw new BadRequestError('invalid_request', { message: `The WhatsApp message is at most ${MESSAGE_MAX} characters.` })
  }
  return text
}

/** The message with this sale's facts in place of `{package}`, `{price}` and `{name}`. */
export function fillMessage(template: string, facts: { package: string; price: string; name: string }): string {
  return template.replace(/\{(package|price|name)\}/g, (_, key: keyof typeof facts) => facts[key])
}
