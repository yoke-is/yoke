// Text the relay shows to people: kept apart so any module can use it without pulling in a
// Durable Object.

/** A device name fit to show: one line, no brackets, at most 40 characters. */
export function cleanName(s: string): string {
  return s
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\p{C}[\]<>{}]/gu, "")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
}
