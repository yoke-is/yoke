// Project-aware adapter for the shared task/epic pill.
import { setView, state } from "../app";
import { openChatTask } from "./chatTaskPanel";
import { openBead } from "../board";
import { pillDot, pillWords } from "../boardLogic";
import { chat } from "../chat";
import { controlContext, withContext } from "../context";
import { taskIdPill } from "./taskIdPill";

/** A click opens the bead beside Chat when this project's chat is showing, otherwise on the
 * Board; `beforeOpen` runs just before it opens. */
export function beadChip(id: string, project: string, { beforeOpen }: { beforeOpen?: () => void } = {}): HTMLElement {
  const inChat = () => state.view === "chat" && state.selected === project;
  const column = chat.beadColumns.get(project)?.get(id);
  const needsYou = chat.beadNeedsYou.get(project)?.has(id) ?? false;
  const mark = chat.beadMarks.get(project)?.get(id) ?? (column ? { epic: false, color: pillDot(column, needsYou), words: pillWords(column, needsYou) } : undefined);
  const priority = chat.beadPriority.get(project);
  const pill = taskIdPill({ id, mark, column, priority: priority?.has(id) ? priority.get(id) ?? null : undefined, size: chat.beadSizes.get(project)?.get(id) }, () => {
    // Decided before `beforeOpen`, which may switch projects: that pill belongs on the Board.
    const beside = inChat();
    beforeOpen?.();
    if (beside) {
      openChatTask(project, id, pill.querySelector<HTMLElement>(".pill-open"));
    } else {
      setView("board");
      void openBead(id);
    }
  }, { action: inChat() ? "Open task details" : "Open on the board" });
  pill.dataset.beadId = id;
  return withContext(pill, controlContext(inChat() ? `Open details for ${id}` : `Open bead ${id} on the board`));
}
