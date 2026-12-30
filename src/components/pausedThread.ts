// Where the window says that Yoke holds a project's agents' thread, and which box resumes it.

import { state } from "../app";
import { chat } from "../chat";
import type { Project } from "../logic";
import { isGuestIn } from "../role";
import { connectionsRunning } from "../stopSignal";
import { agentsPaused } from "../thread";

/** The box whose message resumes `p`'s paused agents' thread; null when it isn't paused, or when
 *  writing wouldn't resume it: for a guest, or while everything is stopped. */
export function resumeBox(p: Project): string | null {
  if (isGuestIn(p.id) || !connectionsRunning() || !agentsPaused(chat.threads.get(p.id) ?? [])) return null;
  return `the message box at the bottom of ${p.id === state.selected ? "" : `${p.name}'s `}Chat`;
}
