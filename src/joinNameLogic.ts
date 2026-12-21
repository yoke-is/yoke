/** Whether a joiner has a name the project's people can see, before an invite lets them in. */

/** The relay hides a name that holds an email address (`personName` in relay/src/text.ts) and the
 *  host then sees "Someone with no name"; this is the same test. */
const ADDRESS = /[^\s@]+@[^\s@]+/;

/** The name to show for `name`: empty when it is blank or holds an email address. */
export function usableName(name: string): string {
  const clean = name.trim().replace(/\s+/g, " ");
  return ADDRESS.test(clean) ? "" : clean;
}

/** True when the signed-in person must add a name before joining: their account has none, or only
 *  one the relay would hide (the browser's sign-in shows the address when there is no name). */
export function needsName(p: { name: string } | null): boolean {
  return !!p && !usableName(p.name);
}
