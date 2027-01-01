// A project Yoke gave its own swarm can be moved back to the swarm it shared, and one moved
// back can be given its own swarm again. A newly added project shows no line: the add is still
// logged, and Remove in the project's menu takes it out of Yoke, leaving its folder.
import { listen } from "@tauri-apps/api/event";
import { call, loadProjects, render, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { withoutAgents, type Project, type UiError } from "../logic";
import { isGuestIn } from "../role";
import { sharingNote, undoHint, type ProjectAction } from "../teamLogic";

/** Latest undoable action on each project, read from disk. */
const done = new Map<string, ProjectAction>();
/** The undone separation for each project that shares its previous swarm by choice. */
const shared = new Map<string, ProjectAction>();
const read = new Set<string>();
/** The projects with an Undo or a separation under way: the action whose Undo was pressed, or `SEPARATING`. */
const working = new Map<string, string>();
const SEPARATING = "separate";
let problem: { id: string; message: string } | null = null;
const RETRY_MS = 30_000;

/** Bumped whenever a project's Undo changes here, so an older read can't put it back. */
const changed = new Map<string, number>();
const touch = (id: string) => changed.set(id, (changed.get(id) ?? 0) + 1);

/** Show the latest undoable action on `id`, from the log (after Yoke added it, say). */
export async function noteLatest(id: string) {
  const at = changed.get(id) ?? 0;
  try {
    const [a, chose] = await Promise.all([
      call<ProjectAction | null>("last_project_action", { id }),
      call<ProjectAction | null>("team_shared_choice", { id }),
    ]);
    if ((changed.get(id) ?? 0) !== at) return;
    if (a && a.kind !== "added") done.set(id, a);
    else done.delete(id);
    if (chose) shared.set(id, chose);
    else shared.delete(id);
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

/** Read a project's log again whenever it changes, whatever changed it: the window reads each project
 *  only once by itself. A read already on its way is dropped, as it may hold what has since closed. */
export function watchActions() {
  void listen<string>("project-action", ({ payload }) => {
    // Its own Undo or move is under way, which reads the log once it ends: until then the line keeps
    // naming what was pressed.
    if (working.has(payload)) return;
    touch(payload);
    void noteLatest(payload);
  });
}

async function dismiss(p: Project, a: ProjectAction) {
  problem = null;
  try {
    await call("dismiss_project_action", { action: a.id });
    done.delete(p.id);
    touch(p.id);
    void noteLatest(p.id);
  } catch (e) {
    problem = { id: p.id, message: (e as UiError).message };
  }
  render();
}

async function undo(p: Project, a: ProjectAction) {
  if (working.has(p.id)) return;
  working.set(p.id, a.id);
  problem = null;
  render();
  try {
    const undone = await call<ProjectAction>("undo_project_action", { action: a.id });
    done.delete(p.id);
    if (undone?.kind === "own_team") shared.set(p.id, undone);
    touch(p.id);
    await loadProjects();
  } catch (e) {
    problem = { id: p.id, message: (e as UiError).message };
  } finally {
    working.delete(p.id);
    void noteLatest(p.id);
    render();
  }
}

async function separate(p: Project) {
  if (working.has(p.id)) return;
  working.set(p.id, SEPARATING);
  problem = null;
  render();
  try {
    const a = await call<ProjectAction>("give_own_team", { id: p.id });
    shared.delete(p.id);
    done.set(p.id, a);
    touch(p.id);
    await loadProjects();
  } catch (e) {
    problem = { id: p.id, message: (e as UiError).message };
  } finally {
    working.delete(p.id);
    void noteLatest(p.id);
    render();
  }
}

/** Disables `b` while an Undo or a separation on `p` is under way, so a double-click sends one. */
function busy(b: HTMLButtonElement, p: Project): HTMLButtonElement {
  b.disabled = working.has(p.id);
  return b;
}

/** The project's own-team line: what was done, with Undo, or the swarm it shares by choice. */
export function teamLine(p: Project): HTMLElement | null {
  if (isGuestIn(p.id)) return null;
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
      withContext(busy(button(working.get(p.id) === a.id ? "Undoing…" : "Undo", () => void undo(p, a), "btn"), p), controlContext(`Undo: ${a.summary}`, p)),
      withContext(busy(button("Done", () => void dismiss(p, a), "link"), p), controlContext(`Close this Undo: ${a.summary}`, p)),
      err,
    );
  }
  const chose = shared.get(p.id);
  if (chose && !withoutAgents(p)) {
    const label = working.get(p.id) === SEPARATING ? "Preparing…" : "Give it its own swarm";
    return h(
      "div",
      { class: "team-line" },
      h("p", {}, sharingNote(chose, state.projects)),
      withContext(busy(button(label, () => void separate(p), "btn"), p), controlContext(`Give ${p.name} its own swarm`, p)),
      err,
    );
  }
  return null;
}
