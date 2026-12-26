// The colour each person is drawn in: the ring around their face and their ticks on the chat's
// rail. Agents are always green, so no person is.

/** Every agent's colour (`--ok`, the green of a working agent). */
export const AGENT_COLOUR = "var(--ok)";

/** Someone a ring is drawn for. */
export interface Ringed {
  /** Their account's id, which everyone in a project knows them by. */
  id?: string | null;
  name: string;
}

/** The colours people start with, whose values for each theme are in theme.css. Each is at least 3:1
 *  on the page and on the sidebar, and none is the agents' green, or the red, amber or mention blue
 *  that mark what needs attention. */
export const RING_COLOURS = ["violet", "sky", "fuchsia", "brown", "slate", "pink", "indigo"].map((c) => `var(--ring-${c})`);

/** `who`'s colour, the same in every window and after each start: it comes from their account's id,
 *  or from their name where that is all that's known. */
export function ringFor({ id, name }: Ringed): string {
  let n = 0x811c9dc5;
  for (const c of id || name.trim().toLowerCase()) n = Math.imul(n ^ c.codePointAt(0)!, 0x01000193) >>> 0;
  // The low bits alone repeat for ids that differ little.
  return RING_COLOURS[((n ^ (n >>> 11)) >>> 0) % RING_COLOURS.length];
}
