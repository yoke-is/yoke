// Each hosted project's list of quiet Urgent tasks, as the Rust core saved it, and the calls that
// lower them, keep them and undo either.
import { call, render } from "./app";
import { loadBeadIds, notedBeads } from "./chat";
import type { UiError } from "./logic";
import { inDoubt, mayBeListed, standing, urgentTasks, type UrgentAnswer, type UrgentRow, type UrgentView } from "./urgentLogic";

/** How often a project's list is read again: a quiet task stays quiet for days. */
const EVERY = 5 * 60_000;

const views = new Map<string, UrgentView>();
const lookedAt = new Map<string, number>();
const busy = new Set<string>();
const problems = new Map<string, string>();
/** How many presses set each project's list: a read that began before one is older. */
const pressed = new Map<string, number>();

function take(project: string, view: UrgentView | null) {
  if (view) views.set(project, view);
  else views.delete(project);
  // The next read of the tasks can say what a change in doubt did.
  if (inDoubt(view)) lookedAt.delete(project);
}

/** Read the project's list again when it is time to. */
export async function lookUrgent(project: string): Promise<void> {
  const now = Date.now();
  const beads = notedBeads(project);
  if (!beads.length || busy.has(project) || now - (lookedAt.get(project) ?? -Infinity) < EVERY) return;
  lookedAt.set(project, now);
  const before = pressed.get(project);
  let view: UrgentView | null;
  try {
    view = await call<UrgentView | null>("urgent_look", { id: project, beads: mayBeListed(beads, now) });
  } catch {
    // The list stays as it was until the next look, which waits only when nothing is in doubt.
    if (inDoubt(views.get(project))) lookedAt.delete(project);
    return;
  }
  // An answer that isn't a list is no list: every read of the tasks looks, so none may throw.
  if (!Array.isArray(view?.answers)) view = null;
  if (pressed.get(project) !== before) return;
  const had = JSON.stringify(views.get(project) ?? null);
  take(project, view);
  if (JSON.stringify(view) !== had) render();
}

/** After a read of the project's tasks: look on however few are Urgent, since the core lists a task
 *  only once its looks have found it free for a day. */
export function urgentTasksRead(project: string): void {
  void lookUrgent(project);
}

/** How many of the project's tasks are Urgent, the listed ones, and the answers to undo. */
export function urgentIn(project: string): { urgent: number; rows: UrgentRow[]; answers: UrgentAnswer[] } {
  const beads = notedBeads(project);
  const view = views.get(project);
  return { urgent: urgentTasks(beads).length, rows: standing(view?.rows ?? [], beads), answers: view?.answers ?? [] };
}

export const urgentBusy = (project: string): boolean => busy.has(project);
export const urgentProblem = (project: string): string | undefined => problems.get(project);

async function act(project: string, command: string, args: Record<string, unknown>) {
  if (busy.has(project)) return;
  busy.add(project);
  problems.delete(project);
  render();
  try {
    const view = await call<UrgentView | null>(command, { id: project, ...args });
    take(project, view);
  } catch (e) {
    const { kind, message } = e as UiError;
    problems.set(project, kind === "refused" || kind === "stopped" ? message : "Couldn't save that. Try again.");
    // Part of it may have gone through, so the list is read again below.
    lookedAt.delete(project);
  } finally {
    pressed.set(project, (pressed.get(project) ?? 0) + 1);
    // Until the tasks are read again, the list would draw from the priorities before the press.
    await loadBeadIds(project);
    busy.delete(project);
  }
  render();
  if (problems.has(project)) await lookUrgent(project);
}

export function dismissUrgentProblem(project: string): void {
  problems.delete(project);
  render();
}

/** `ids`: the tasks the card shows, so nothing it doesn't show is touched. */
export const lowerUrgent = (project: string, ids: string[]) => act(project, "urgent_lower", { beads: ids });
export const keepUrgent = (project: string, ids: string[]) => act(project, "urgent_keep", { beads: ids });
export const undoUrgent = (project: string, answer: number) => act(project, "urgent_undo", { answer });
