// Keep improving: the message that asks a project's Concierge to keep, or stop, the
// improver and the schedule that wakes it. The exact setup command reaches the Concierge
// in Yoke's preamble (src-tauri/src/preamble.rs), never in the visible chat.

import type { Project } from "./logic";

/** What the Concierge is told when Keep improving is turned `on` or off for `p`. */
export function improvingMessage(p: Pick<Project, "name">, on: boolean): string {
  if (on)
    return [
      `Keep improving is now on for ${p.name}. From now on every task ends with a short look back at what would have made it easier, and each lesson is filed as a task.`,
      "Keep an agent named improver in this swarm (skip it if it already exists), with a check every 10 minutes that wakes it whenever a lesson is ready and it's idle, as your instructions for this project describe.",
      "The improver works the top ready lesson through the usual PR, review and merge flow, keeps each change small (about 150 lines), and asks me first before anything I'd see changes. Reply with what you set up.",
    ].join("\n\n");
  return [
    `Keep improving is now off for ${p.name}. Tasks no longer end with a look back.`,
    "Remove the improver's check, the schedule named improve, and let the improver agent go once it's idle. Leave the lessons already filed as they are. Reply with what you changed.",
  ].join("\n\n");
}
