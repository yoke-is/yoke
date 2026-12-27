// A joined project whose host moved it to a new room has that room's id from then on. What was typed
// for the old id goes with it, and so does what still settles for it: a post that fails, or speech
// written down after the move.
import { dropCardDrafts, takeCardDrafts } from "./cardDrafts";
import { endMove, homeOf, noteMove } from "./projectHome";
import { takeProjectDrafts } from "./settingsDrafts";

/** Project `from` is now `to`: its unsent words go there. True the first time, when it moved any. */
export function moveDrafts(from: string, to: string): boolean {
  if (homeOf(from) === to) return false;
  const cards = takeCardDrafts(from, to);
  const boxes = takeProjectDrafts(from, to);
  noteMove(from, to);
  return cards || boxes;
}

/** Room `project` was joined, so it is a project of its own, also when another moved away from it. */
export function ownAgain(project: string) {
  if (endMove(project)) dropCardDrafts(project);
}
