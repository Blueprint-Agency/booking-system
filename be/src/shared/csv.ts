/**
 * A CSV as the file a person downloads: the text behind a UTF-8 byte-order
 * mark. Excel on Windows reads a CSV without one in the machine's old code page,
 * and turns every "··" and "—" in it to garbage.
 *
 * The one place the mark is added, so every export has it. Added to the
 * response, not to the text: `financeCsv` and `receiptsCsv` stay plain rows
 * whose first column is called what it says.
 */
export const csvFile = (csv: string): string => `\uFEFF${csv}`

/**
 * One cell. Text a spreadsheet would run as a formula (`=`, `+`, `-`, `@`, or a
 * tab or carriage return first) is kept as text by a leading apostrophe: a
 * member names themselves, and their name must not become a formula on the
 * bookkeeper's machine. A number is ours and stays one, minus sign and all.
 * Quoted when it holds a comma, quote or line break.
 */
export function csvCell(value: string | number | null): string {
  if (value == null) return ''
  const text = typeof value === 'string' && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}
