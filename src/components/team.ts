// "Give this project its own team": offered on a project that still shares its
// Concierge, asked once in place, then shown done with Undo.
import { call, loadProjects, render, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { confirmText, offerText, projectsKey, undoHint, type ProjectAction } from "../teamLogic";

const offers = new Map<string, boolean>();
const asked = new Set<string>();
/** Each project's latest undoable action, from the log on disk, shown with Undo. */
const done = new Map<string, ProjectAction>();
/** Projects whose latest action has been read from the log this session. */
const read = new Set<string>();
let asking: string | null = null;
let working: string | null = null;
let problem: { id: string; message: string } | null = null;

/** The projects' kitchens as last checked: when they change, every offer is checked again. */
let checkedFor = "";
const RETRY_MS = 30_000;

/** Bumped by every check, so only the latest answer for a project is kept. */
const generation = new Map<string, number>();

async function checkOffer(id: string) {
  const gen = (generation.get(id) ?? 0) + 1;
  generation.set(id, gen);
  let answer: boolean | null = null;
  try {
    answer = await call<boolean>("team_offer", { id });
  } catch {
    setTimeout(() => {
      // Only if no later check has started since.
      if (generation.get(id) !== gen) return;
      asked.delete(id);
      render();
    }, RETRY_MS);
  }
  if (generation.get(id) !== gen) return;
  if (answer === null) offers.delete(id);
  else offers.set(id, answer);
  render();
}

function recheckWhenProjectsChange() {
  const key = projectsKey(state.projects);
  if (key === checkedFor) return;
  checkedFor = key;
  asked.clear();
  // Until each is checked again, nothing is offered on an answer that may be stale,
  // and checks still on their way are dropped.
  offers.clear();
  for (const [id, gen] of generation) generation.set(id, gen + 1);
}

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

async function give(p: Project) {
  asking = null;
  working = p.id;
  problem = null;
  render();
  try {
    done.set(p.id, await call<ProjectAction>("give_own_team", { id: p.id }));
    touch(p.id);
    offers.set(p.id, false);
    await loadProjects();
  } catch (e) {
    problem = { id: p.id, message: (e as UiError).message };
  } finally {
    working = null;
    render();
  }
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
    asked.delete(p.id);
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
  recheckWhenProjectsChange();
  if (!asked.has(p.id)) {
    asked.add(p.id);
    queueMicrotask(() => void checkOffer(p.id));
  }
  if (!offers.get(p.id)) return null;
  if (working === p.id) return h("div", { class: "team-line" }, h("p", {}, `Starting ${p.name}'s own Concierge…`));
  if (asking === p.id) {
    return h(
      "div",
      { class: "team-line", role: "group", "aria-label": `Give ${p.name} its own team` },
      h("p", {}, confirmText(p, state.projects)),
      withContext(button(`Give ${p.name} its own team`, () => void give(p), "btn primary"), controlContext(`Confirm: give ${p.name} its own team`, p)),
      button("Cancel", () => ((asking = null), render()), "btn"),
    );
  }
  return h(
    "div",
    { class: "team-line" },
    h("p", {}, offerText(p, state.projects)),
    withContext(button("Give this project its own team", () => ((asking = p.id), render()), "btn"), controlContext(`Give ${p.name} its own team`, p)),
    err,
  );
}
