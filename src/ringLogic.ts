import { ringChoice } from "./ringChoice";

// The colour each person is drawn in: the ring around their face and their ticks on the chat's
// rail. Agents are always green, so no person is.

/** Every agent's colour (`--ok`, the green of a working agent). */
export const AGENT_COLOUR = "var(--ok)";

/** Someone a ring is drawn for. */
export interface Ringed {
  /** Their account's id, which everyone in a project knows them by. */
  id?: string | null;
  name: string;
  /** The colour they chose in Edit profile, as it came from the relay or the host's Mac. */
  ring?: string | null;
}

/** The colours people start with and are offered: `token` draws one, with a value for each theme in
 *  theme.css, and `hex`, the light theme's, is what is kept when someone chooses it. Each is at least
 *  3:1 on the page and on the sidebar, and none is the agents' green, or the red, amber or mention
 *  blue that mark what needs attention. */
export const RINGS = Object.entries({ violet: "#7c3aed", sky: "#0284c7", fuchsia: "#c026d3", brown: "#92400e", slate: "#475569", pink: "#be185d", indigo: "#4338ca" })
  .map(([name, hex]) => ({ token: `var(--ring-${name})`, hex }));
export const RING_COLOURS = RINGS.map((r) => r.token);

/** What draws the chosen colour `hex`: its token when it is one of ours, so it suits the theme. */
export const drawn = (hex: string): string => RINGS.find((r) => r.hex === hex)?.token ?? hex;

/** `who`'s colour, the same in every window and after each start: the one they chose, else one from
 *  their account's id, or from their name where that is all that's known. A choice nobody could have
 *  made here (a green, or not a colour at all) counts as none. */
export function ringFor({ id, name, ring }: Ringed): string {
  const chosen = ringChoice(ring);
  if (chosen) return drawn(chosen);
  let n = 0x811c9dc5;
  for (const c of id || name.trim().toLowerCase()) n = Math.imul(n ^ c.codePointAt(0)!, 0x01000193) >>> 0;
  // The low bits alone repeat for ids that differ little.
  return RING_COLOURS[((n ^ (n >>> 11)) >>> 0) % RING_COLOURS.length];
}
