// The project's Accountable person in its details: the host picks who is Accountable for the project
// as a whole; a guest sees who it is. The core keeps the pick and refuses anyone else's change.

import { call, render } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { refusedWhilePreparing, type Project, type UiError } from "../logic";
import { arciName } from "../arciPeople";
import {
  accountableLine,
  changeArgs,
  choiceKey,
  currentKey,
  readProjectAccountable,
  type ProjectAccountable,
  type ProjectAccountableView,
} from "../projectAccountableLogic";
import { spelled } from "../spelledName";

/** How long a read is shown before the next draw reads again: people join, leave and change roles. */
export const READ_MS = 30_000;

const views = new Map<string, { view: ProjectAccountableView; at: number }>();
const guestViews = new Map<string, { now: ProjectAccountable | null; at: number }>();
const reading = new Set<string>();
/** Why the last read failed; it waits for Try again. */
const problems = new Map<string, string>();
/** Why the last change was refused; it stays until the next change. */
const refusals = new Map<string, string>();
/** After a change: who it was before, offered back with Undo. */
const undos = new Map<string, { before: ProjectAccountable; version: number }>();
const busy = new Set<string>();
/** Bumped by each change, so a read that started before one never puts back what it replaced. */
const changes = new Map<string, number>();

const said = (e: unknown, otherwise: string) => (e as UiError | null)?.message || otherwise;

async function read(id: string) {
  if (reading.has(id)) return;
  reading.add(id);
  const startedAfter = changes.get(id) ?? 0;
  try {
    const view = await call<ProjectAccountableView | null>("project_accountable", { id });
    if (!view?.now || !Array.isArray(view.choices)) throw new Error("Couldn't read who is Accountable.");
    const cached = views.get(id);
    if (cached && ((changes.get(id) ?? 0) !== startedAfter || cached.view.version > view.version)) return;
    views.set(id, { view, at: Date.now() });
    // Changed since by anyone else (a rename too): Undo would no longer put back what the host saw.
    if ((undos.get(id)?.version ?? Infinity) < view.version) undos.delete(id);
    problems.delete(id);
  } catch (e) {
    // Refused before the swarm is ready: the app redraws once it is, and that reads again.
    if (refusedWhilePreparing(e)) return;
    problems.set(id, said(e, "Couldn't read who is Accountable."));
    views.delete(id);
  } finally {
    reading.delete(id);
  }
  render();
}

/** Change who is Accountable; an Undo sends the count of the change it undoes, so it is refused
 *  after any change since. */
async function change(id: string, name: string, member: string | null, undoOf?: number) {
  const undo = undoOf !== undefined;
  const seen = views.get(id);
  if (!seen || busy.has(id)) return;
  busy.add(id);
  changes.set(id, (changes.get(id) ?? 0) + 1);
  render();
  try {
    const view = await call<ProjectAccountableView>("project_accountable_set", { id, name, member, version: undoOf ?? seen.view.version });
    views.set(id, { view, at: Date.now() });
    refusals.delete(id);
    const before = view.before;
    if (undo || !before || currentKey(before) === currentKey(view.now)) undos.delete(id);
    else undos.set(id, { before, version: view.version });
  } catch (e) {
    refusals.set(id, said(e, "Couldn't change who is Accountable."));
    undos.delete(id);
    // What it is now, from whoever changed it since.
    views.delete(id);
    void read(id);
  } finally {
    busy.delete(id);
    render();
  }
}

/** The host's row: who is Accountable, a picker of the project's people, and Undo after a change. */
export function projectAccountableHost(p: Project): HTMLElement {
  const seen = views.get(p.id);
  if ((!seen || Date.now() - seen.at > READ_MS) && !problems.has(p.id)) void read(p.id);
  const problem = problems.get(p.id);
  const refused = refusals.get(p.id);
  const retry = problem ? button("Try again", () => (problems.delete(p.id), void read(p.id)), "link") : null;
  if (!seen) return h("span", { class: "project-accountable" }, problem ?? "…", problem ? " " : null, retry);
  const { view } = seen;
  const select = h(
    "select",
    { "aria-label": `Accountable for ${p.name}` },
    ...view.choices.map((c) => h("option", { value: choiceKey(c) }, spelled(arciName(c)))),
  );
  select.value = currentKey(view.now);
  // A pick the choices no longer list reads as the host's, as the core shows it.
  if (select.value !== currentKey(view.now)) select.selectedIndex = 0;
  select.disabled = busy.has(p.id);
  select.addEventListener("change", () => {
    const choice = view.choices.find((c) => choiceKey(c) === select.value);
    if (!choice) return;
    const { name, member } = changeArgs(choice);
    void change(p.id, name, member);
  });
  const was = undos.get(p.id);
  const undo = was
    ? button("Undo", () => void (was.before.chosen ? change(p.id, was.before.name, was.before.id ?? null, was.version) : change(p.id, "", null, was.version)), "link")
    : null;
  return h(
    "span",
    { class: "project-accountable" },
    withContext(select, controlContext(`Choose who is Accountable for ${p.name} as a whole`, p)),
    view.now.chosen ? null : " (project owner, by default)",
    undo ? " · " : null,
    undo,
    refused ? h("span", { class: "error", role: "alert" }, ` ${refused}`) : null,
  );
}

/** A guest's facts rows: who is Accountable, as the host sent it; only the host's window changes
 *  it. None from a host whose Yoke doesn't send it. */
export function projectAccountableGuest(p: Project): HTMLElement[] {
  const seen = guestViews.get(p.id);
  if ((!seen || Date.now() - seen.at > READ_MS) && !reading.has(`guest ${p.id}`)) {
    reading.add(`guest ${p.id}`);
    // A call that fails before it returns a promise still counts as a failed read.
    void Promise.resolve()
      .then(() => call<{ project?: unknown } | null>("room_accountable", { id: p.id }))
      .then(
        (sent) => readProjectAccountable(sent?.project),
        () => seen?.now ?? null,
      )
      .then((now) => {
        const changed = JSON.stringify(now) !== JSON.stringify(seen?.now ?? null);
        guestViews.set(p.id, { now, at: Date.now() });
        if (changed || !seen) render();
      })
      .finally(() => reading.delete(`guest ${p.id}`));
  }
  const now = seen?.now;
  if (!now) return [];
  return [h("dt", {}, "Accountable"), h("dd", { class: "project-accountable" }, accountableLine(now))];
}

/** Forget what was read, as when the window starts over (tests). */
export function forgetProjectAccountable() {
  views.clear();
  guestViews.clear();
  problems.clear();
  refusals.clear();
  undos.clear();
  busy.clear();
  reading.clear();
  changes.clear();
}
