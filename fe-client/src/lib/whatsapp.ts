/**
 * A WhatsApp link that opens a chat with `phone`, `message` already typed. Null
 * without a number: the caller then offers no link, since there is no number
 * but the studio's own to fall back to.
 *
 * Digits only, country code first and no `+` — WhatsApp's own deep-link format.
 */
export function whatsappHref(phone: string | null | undefined, message: string): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (!digits) return null;
  const text = encodeURIComponent(message);
  return `https://api.whatsapp.com/send/?phone=${digits}&text=${text}&type=phone_number&app_absent=0`;
}
