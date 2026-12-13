// Project-aware adapter for the shared task/epic pill.
import { setView, state } from "../app";
import { openChatTask } from "./chatTaskPanel";
import { openBead } from "../board";
import { pillDot, pillWords } from "../boardLogic";
import { chat } from "../chat";
import { controlContext, withContext } from "../context";
import { taskIdPill } from "./taskIdPill";

export function beadChip(id: string, project: string): HTMLElement {
  const column = chat.beadColumns.get(project)?.get(id);
  const needsYou = chat.beadNeedsYou.get(project)?.has(id) ?? false;
  const mark = chat.beadMarks.get(project)?.get(id) ?? (column ? { epic: false, color: pillDot(column, needsYou), words: pillWords(column, needsYou) } : undefined);
  const priority = chat.beadPriority.get(project);
  const pill = taskIdPill({ id, mark, column, priority: priority?.has(id) ? priority.get(id) ?? null : undefined, size: chat.beadSizes.get(project)?.get(id) }, () => {
    if (state.view === "chat" && state.selected === project) {
      openChatTask(project, id, pill.querySelector<HTMLElement>(".pill-open"));
    } else {
      setView("board");
      void openBead(id);
    }
  }, { action: state.view === "chat" ? "Open task details" : "Open on the board" });
  return withContext(pill, controlContext(`Open details for ${id}`));
}
