// "Give this project its own team": offered on a project that still shares its
// Concierge, asked once in place, then shown done with Undo.
import { call, loadProjects, render, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { confirmText, offerText, undoHint, type ProjectAction } from "../teamLogic";

const offers = new Map<string, boolean>();
const asked = new Set<string>();
/** The action just taken on each project, shown with Undo until it is undone. */
const done = new Map<string, ProjectAction>();
let asking: string | null = null;
let working: string | null = null;
let problem: { id: string; message: string } | null = null;

/** The projects' kitchens as last checked: when they change, every offer is checked again. */
let checkedFor = "";
const RETRY_MS = 30_000;

async function checkOffer(id: string) {
  asked.add(id);
  try {
    offers.set(id, await call<boolean>("team_offer", { id }));
  } catch {
    offers.delete(id);
    setTimeout(() => asked.delete(id), RETRY_MS);
  }
  render();
}

function recheckWhenProjectsChange() {
  const key = state.projects.map((p) => `${p.id}=${p.kitchen.host}/${p.kitchen.name}`).join(",");
  if (key === checkedFor) return;
  checkedFor = key;
  asked.clear();
}

/** Show the latest undoable action on `id` (after Yoke added it, say). */
export async function noteLatest(id: string) {
  try {
    const a = await call<ProjectAction | null>("last_project_action", { id });
    if (a) done.set(id, a);
  } catch {
    /* nothing to offer */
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
    offers.set(p.id, false);
    await loadProjects();
  } catch (e) {
    problem = { id: p.id, message: (e as UiError).message };
  } finally {
    working = null;
    render();
  }
}

async function undo(p: Project, a: ProjectAction) {
  working = p.id;
  problem = null;
  render();
  try {
    await call("undo_project_action", { action: a.id });
    done.delete(p.id);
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
  const a = done.get(p.id);
  if (a) {
    return h(
      "div",
      { class: "team-line" },
      h("p", {}, a.summary, " ", h("span", { class: "muted" }, undoHint(a, state.projects))),
      withContext(button(working === p.id ? "Undoing…" : "Undo", () => void undo(p, a), "btn"), controlContext(`Undo: ${a.summary}`, p)),
      button("Done", () => (done.delete(p.id), render()), "link"),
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
