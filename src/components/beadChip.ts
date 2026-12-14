// Project-aware adapter for the shared task/epic pill.
import { setView } from "../app";
import { openBead } from "../board";
import { pillDot, pillWords } from "../boardLogic";
import { chat } from "../chat";
import { controlContext, withContext } from "../context";
import { taskIdPill } from "./taskIdPill";

/** `beforeOpen` runs before the click switches to the Board and opens the bead. */
export function beadChip(id: string, project: string, { beforeOpen }: { beforeOpen?: () => void } = {}): HTMLElement {
  const column = chat.beadColumns.get(project)?.get(id);
  const needsYou = chat.beadNeedsYou.get(project)?.has(id) ?? false;
  const mark = chat.beadMarks.get(project)?.get(id) ?? (column ? { epic: false, color: pillDot(column, needsYou), words: pillWords(column, needsYou) } : undefined);
  const priority = chat.beadPriority.get(project);
  const pill = taskIdPill({ id, mark, column, priority: priority?.has(id) ? priority.get(id) ?? null : undefined, size: chat.beadSizes.get(project)?.get(id) }, () => {
    beforeOpen?.();
    setView("board");
    void openBead(id);
  });
  return withContext(pill, controlContext(`Open bead ${id} on the board`));
}
