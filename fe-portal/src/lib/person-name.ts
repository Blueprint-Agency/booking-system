/**
 * A member's name as staff read it. Someone who typed their name all in lower
 * case ("yvonne tan") reads as "Yvonne Tan": each word, and each part after a
 * hyphen or apostrophe, starts with a capital. A name with any capital in it
 * is left exactly as typed, so "McDonald" or "de la Cruz" written by its owner
 * keeps its own spelling.
 */
export function displayName(name: string): string {
  if (name !== name.toLowerCase()) return name;
  return name.replace(/(^|[\s\-'’])(\p{Ll})/gu, (_, before: string, letter: string) => before + letter.toUpperCase());
}
