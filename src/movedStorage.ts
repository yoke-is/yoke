import { holdMovedDrafts } from "./cardDrafts";
import { holdMovedAsks } from "./mergeAskStore";
import { noteMoved, surelyMoved, type Listed } from "./movedProjects";
import { forgetLastSync } from "./components/syncOutcomeLogic";
import { holdMovedNews } from "./taskNews";

/** Take the app's list of projects, and clear the window's storage of the words of any that moved.
 *  This window still has them until it closes, and saves them again, but for the last sync's line, if
 *  the list then says one hasn't. */
export function takeMoved(projects: readonly Listed[]) {
  if (!noteMoved(projects)) return;
  holdMovedNews();
  holdMovedAsks();
  holdMovedDrafts();
  for (const p of projects) if (surelyMoved(p.id)) forgetLastSync(p.id);
}
