import { holdMovedDrafts } from "./cardDrafts";
import { holdMovedAsks } from "./mergeAskStore";
import { hasMoved, noteMoved } from "./movedProjects";
import { forgetLastSync } from "./components/syncOutcomeLogic";
import { holdMovedNews } from "./taskNews";

/** Take the app's list of projects, and clear the window's storage of the words of any that moved.
 *  This window still has them until it closes. */
export function takeMoved(projects: readonly { id: string; moved?: boolean }[]) {
  if (!noteMoved(projects)) return;
  holdMovedNews();
  holdMovedAsks();
  holdMovedDrafts();
  for (const p of projects) if (hasMoved(p.id)) forgetLastSync(p.id);
}
