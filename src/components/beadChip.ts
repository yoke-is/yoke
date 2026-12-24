// Project-aware adapter for the shared task/epic/idea pill.
import { state } from "../app";
import { openProjectTask } from "./chatTaskPanel";
import { pillDot, pillWords } from "../boardLogic";
import { chat } from "../chat";
import { controlContext, withContext } from "../context";
import { taskIdPill } from "./taskIdPill";

export function beadChip(id: string, project: string, { beforeOpen }: { beforeOpen?: () => void } = {}): HTMLElement {
  const idea = chat.ideas.get(project)?.get(id);
  if (idea !== undefined) {
    const pill = taskIdPill({ id, idea }, () => {
      beforeOpen?.();
      void import("./ideasView").then((m) => m.openIdea(project, id));
    }, { action: "Open in Ideas" });
    pill.dataset.beadId = id;
    return withContext(pill, controlContext(`Open idea ${id} in Ideas`));
  }
  const inProject = state.selected === project;
  const column = chat.beadColumns.get(project)?.get(id);
  const needsYou = chat.beadNeedsYou.get(project)?.has(id) ?? false;
  const mark = chat.beadMarks.get(project)?.get(id) ?? (column ? { epic: false, color: pillDot(column, needsYou), words: pillWords(column, needsYou) } : undefined);
  const priority = chat.beadPriority.get(project);
  const pill = taskIdPill({ id, mark, column, priority: priority?.has(id) ? priority.get(id) ?? null : undefined, size: chat.beadSizes.get(project)?.get(id) }, () => {
    openProjectTask(project, id, pill.querySelector<HTMLElement>(".pill-open"), beforeOpen);
  }, { action: inProject ? "Open task details" : "Open on the board" });
  pill.dataset.beadId = id;
  return withContext(pill, controlContext(inProject ? `Open details for ${id}` : `Open bead ${id} on the board`));
}
