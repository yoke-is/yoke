// A bead's pill, the same wherever it shows (a chat message, the composer, an agent's row):
// its status dot, its priority chiclet and its id; a click opens its card on the Board.

import { setView } from "../app";
import { openBead } from "../board";
import { pillDot, pillWords } from "../boardLogic";
import { chat } from "../chat";
import { beadPill } from "./beadPill";

/** A bead as a pill: its status dot, its priority chiclet (unless `priority` is false, where
 *  space is short) and its id; a click opens its card on the Board. */
export function beadChip(id: string, project: string, { priority: showPriority = true } = {}): HTMLElement {
  const open = () => {
    setView("board");
    void openBead(id);
  };
  const column = chat.beadColumns.get(project)?.get(id);
  // Its column alone, until the marks are worked out from the project's beads.
  const needsYou = chat.beadNeedsYou.get(project)?.has(id) ?? false;
  const mark = chat.beadMarks.get(project)?.get(id) ?? (column ? { epic: false, color: pillDot(column, needsYou), words: pillWords(column, needsYou) } : undefined);
  const priority = chat.beadPriority.get(project);
  return beadPill(id, open, { mark, column, showPriority, priority: priority?.has(id) ? priority.get(id) ?? null : undefined });
}
