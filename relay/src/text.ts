// Text the relay shows to people: kept apart so any module can use it without pulling in a
// Durable Object.

/** A person's name fit to show to anyone in their project: empty when it holds an email address,
 *  as Clerk's name fields can (or a name the relay stored before it stopped using the email for it),
 *  since the address is for Owners alone. */
export function personName(name: string): string {
  return /[^\s@]+@[^\s@]+/.test(name) ? "" : name;
}

/** What the host's app is told for someone with no name: released apps leave a person with an
 *  empty name out of who can be Accountable or Responsible. Only what goes to the host's app carries
 *  it; the stored name, the log and a joiner's own answer stay empty. */
export const NO_NAME = "Someone with no name";
export const hostsName = (name: string) => personName(name) || NO_NAME;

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
