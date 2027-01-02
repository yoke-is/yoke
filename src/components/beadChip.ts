// Project-aware adapter for the shared task/epic pill.
import { state } from "../app";
import { openInboxTask, openProjectTask } from "./chatTaskPanel";
import { pillDot, pillWords } from "../boardLogic";
import { chat } from "../chat";
import { controlContext, withContext } from "../context";
import { taskIdPill } from "./taskIdPill";

/** `inInbox`: a pill in the Inbox, which opens its task there. */
export function beadChip(id: string, project: string, { inInbox = false }: { inInbox?: boolean } = {}): HTMLElement {
  const inProject = inInbox || state.selected === project;
  const column = chat.beadColumns.get(project)?.get(id);
  const needsYou = chat.beadNeedsYou.get(project)?.has(id) ?? false;
  const mark = chat.beadMarks.get(project)?.get(id) ?? (column ? { epic: false, color: pillDot(column, needsYou), words: pillWords(column, needsYou) } : undefined);
  const priority = chat.beadPriority.get(project);
  const pill = taskIdPill({ id, mark, column, priority: priority?.has(id) ? priority.get(id) ?? null : undefined, size: chat.beadSizes.get(project)?.get(id) }, () => {
    (inInbox ? openInboxTask : openProjectTask)(project, id, pill.querySelector<HTMLElement>(".pill-open"));
  }, { action: inProject ? "Open task details" : "Open on the board" });
  pill.dataset.beadId = id;
  return withContext(pill, controlContext(inProject ? `Open details for ${id}` : `Open bead ${id} on the board`));
}
