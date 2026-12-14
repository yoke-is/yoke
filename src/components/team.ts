// A newly added project can be removed with Undo, and a project Yoke gave its own swarm
// can be moved back to the swarm it shared.
import { call, loadProjects, render, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { undoHint, type ProjectAction } from "../teamLogic";

/** Latest undoable action on each project, read from disk. */
const done = new Map<string, ProjectAction>();
const read = new Set<string>();
let working: string | null = null;
let problem: { id: string; message: string } | null = null;
const RETRY_MS = 30_000;

/** Bumped whenever a project's Undo changes here, so an older read can't put it back. */
const changed = new Map<string, number>();
const touch = (id: string) => changed.set(id, (changed.get(id) ?? 0) + 1);

/** Show the latest undoable action on `id`, from the log (after Yoke added it, say). */
export async function noteLatest(id: string) {
  const at = changed.get(id) ?? 0;
  try {
    const a = await call<ProjectAction | null>("last_project_action", { id });
    if ((changed.get(id) ?? 0) !== at) return;
    if (a) done.set(id, a);
    else done.delete(id);
  } catch {
    // Read again later, as the offer is.
    setTimeout(() => {
      read.delete(id);
      render();
    }, RETRY_MS);
    return;
  }
  render();
}

async function dismiss(p: Project, a: ProjectAction) {
  problem = null;
  try {
    await call("dismiss_project_action", { action: a.id });
    done.delete(p.id);
    touch(p.id);
  } catch (e) {
    problem = { id: p.id, message: (e as UiError).message };
  }
  render();
}

async function undo(p: Project, a: ProjectAction) {
  working = p.id;
  problem = null;
  render();
  try {
    await call("undo_project_action", { action: a.id });
    done.delete(p.id);
    touch(p.id);
    await loadProjects();
  } catch (e) {
    problem = { id: p.id, message: (e as UiError).message };
  } finally {
    working = null;
    render();
  }
}

/** The project's own-team line: the offer, its confirm, or what was done with Undo. */
export function teamLine(p: Project): HTMLElement | null {
  if (state.role === "guest") return null;
  const err = problem?.id === p.id ? h("p", { class: "error" }, problem.message) : null;
  // The log outlives the app: after a restart, Undo comes back from it.
  if (!read.has(p.id)) {
    read.add(p.id);
    queueMicrotask(() => void noteLatest(p.id));
  }
  const a = done.get(p.id);
  if (a) {
    return h(
      "div",
      { class: "team-line" },
      h("p", {}, a.summary, " ", h("span", { class: "muted" }, undoHint(a, state.projects))),
      withContext(button(working === p.id ? "Undoing…" : "Undo", () => void undo(p, a), "btn"), controlContext(`Undo: ${a.summary}`, p)),
      withContext(button("Done", () => void dismiss(p, a), "link"), controlContext(`Close this Undo: ${a.summary}`, p)),
      err,
    );
  }
  return null;
}
