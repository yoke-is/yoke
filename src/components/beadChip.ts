// Project-aware adapter for the shared task/epic pill.
import { state } from "../app";
import { openProjectTask } from "./chatTaskPanel";
import { pillDot, pillWords } from "../boardLogic";
import { chat } from "../chat";
import { controlContext, withContext } from "../context";
import { beadKind } from "./inboxKind";
import { taskIdPill } from "./taskIdPill";

export function beadChip(id: string, project: string, { beforeOpen }: { beforeOpen?: () => void } = {}): HTMLElement {
  const inProject = state.selected === project;
  const column = chat.beadColumns.get(project)?.get(id);
  const needsYou = chat.beadNeedsYou.get(project)?.has(id) ?? false;
  const mark = chat.beadMarks.get(project)?.get(id) ?? (column ? { epic: false, color: pillDot(column, needsYou), words: pillWords(column, needsYou) } : undefined);
  const priority = chat.beadPriority.get(project);
  const pill = taskIdPill({ id, mark, epic: beadKind(project, id) === "epic", column, priority: priority?.has(id) ? priority.get(id) ?? null : undefined, size: chat.beadSizes.get(project)?.get(id) }, () => {
    openProjectTask(project, id, pill.querySelector<HTMLElement>(".pill-open"), beforeOpen);
  }, { action: inProject ? "Open task details" : "Open on the board" });
  pill.dataset.beadId = id;
  return withContext(pill, controlContext(inProject ? `Open details for ${id}` : `Open bead ${id} on the board`));
}
