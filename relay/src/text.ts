// Text the relay shows to people: kept apart so any module can use it without pulling in a
// Durable Object.

/** A person's name fit to show to anyone in their project: empty when it holds an email address,
 *  as Clerk's name fields can (or a name the relay stored before it stopped using the email for it),
 *  since the address is for Owners alone. */
export function personName(name: string): string {
  return /[^\s@]+@[^\s@]+/.test(name) ? "" : name;
}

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
