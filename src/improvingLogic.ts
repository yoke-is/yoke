// Keep improving: the message that asks a project's Concierge to keep, or stop, the
// improver cook and the schedule that wakes it.

import type { Project } from "./logic";

/** The schedule's check: quiet (exit 0) with no ready retro bead; otherwise it lists them and
 *  fails, which tickets the improver. A failing bd also fails, so a broken check isn't silent. */
export const IMPROVE_CHECK =
  `out=$(bd ready --label retro --limit 0 --json) || exit 2; ` +
  `[ "$(printf %s "$out" | jq length)" = 0 ] && exit 0; ` +
  `bd ready --label retro --limit 0; exit 1`;

/** What the Concierge is told when Keep improving is turned `on` or off for `p`. */
export function improvingMessage(p: Pick<Project, "name">, on: boolean): string {
  if (on)
    return [
      `Keep improving is now on for ${p.name}. From now on every ticket ends with a short retro, and its lessons become beads labeled retro.`,
      "Keep a cook named improver in this project's kitchen, and a schedule that wakes it only when a retro bead is ready (skip either if it exists):",
      "```sh\n" + `kitchen schedule add improve --every 1h --to improver --run '${IMPROVE_CHECK}'` + "\n```",
      "The improver works the top ready retro bead through the usual PR, review and merge flow, keeps each change small (about 150 lines), and asks me first before anything I'd see changes. Reply with what you set up.",
    ].join("\n\n");
  return [
    `Keep improving is now off for ${p.name}. Tickets no longer ask for a retro.`,
    "Remove the improve schedule (kitchen schedule rm improve) and retire the improver cook once it's idle. Leave the existing retro beads as they are. Reply with what you changed.",
  ].join("\n\n");
}
