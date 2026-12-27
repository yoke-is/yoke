// People waiting to be let in to the projects this person runs: a bar above every view with Let in
// and Not now for each, and the same people at the top of People until they are answered.
import { call, render, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import type { Project, UiError } from "../logic";
import { initials } from "../memberAvatarsLogic";
import { memberAvatar, photoAt } from "../photos";
import { isGuestIn, joinedIn, shutOut } from "../role";
import { roleName } from "../roleNames";
import { letIn, takeOut, waitingToJoin } from "../room";
import { ASKED_AGAIN_CHECK, REMOVED_BEFORE_NOTE } from "../shareLogic";
import { askKey, putAway, removing } from "../waitingAsks";
import { toast } from "./toast";

interface Waiter { project: Project; key: string; id: string; name: string; photo: string | null; role: string; again: boolean; returning: boolean }

/** Being let in or removed, or let in with the list that says so still on its way. */
const answering = new Set<string>();
const problems = new Map<string, string>();

/** Who waits in `p`, when it is this person's to answer: the project's creator lets people in. */
function waitersIn(p: Project): Waiter[] {
  const v = isGuestIn(p.id) ? joinedIn(p.id) : undefined;
  const people = v ? (v.server?.mine && !shutOut(v) ? v.server.people.filter((m) => !m.admitted) : []) : p.on_mac ? [] : waitingToJoin(p);
  return people.map((m) => ({
    project: p, key: askKey(p.id, m.id), id: m.id, name: m.name.trim() || "Someone with no name", photo: m.photo ?? null,
    role: roleName(m.role ?? "collaborator"), again: "asked_again" in m && !!m.asked_again, returning: !!m.returning,
  }));
}

/** Whether it is known who is in `p`. The web app reads the people of the project it has open alone, and
 *  once they are read its creator is always among them. */
const peopleRead = (p: Project) => !isGuestIn(p.id) || !!joinedIn(p.id)?.server?.people.length;

/** Everyone waiting, once the answers and problems of those no longer waiting are forgotten. */
function waiters(): Waiter[] {
  const all = state.projects.flatMap(waitersIn);
  const keys = new Set(all.map((w) => w.key));
  const read = new Set(state.projects.filter(peopleRead).map((p) => p.id));
  const gone = (k: string) => !keys.has(k) && read.has((JSON.parse(k) as [string, string])[0]);
  for (const k of answering) if (gone(k)) answering.delete(k);
  for (const k of problems.keys()) if (gone(k)) problems.delete(k);
  return all;
}

async function answer(w: Waiter, act: "admit" | "remove"): Promise<void> {
  if (answering.has(w.key)) return;
  answering.add(w.key);
  problems.delete(w.key);
  render();
  let problem: string | null = null;
  if (isGuestIn(w.project.id)) {
    try {
      const to = { id: w.project.id, member: w.id };
      await (act === "admit" ? call("server_admit", to) : removing(w.project.id, w.id, () => call("server_remove", to)));
    } catch (e) {
      problem = (e as UiError | null)?.message || "That didn't go through. Try again.";
    }
  } else problem = await (act === "admit" ? letIn : takeOut)(w.project, w.id);
  if (problem !== null) {
    answering.delete(w.key);
    // Part of it may have gone through, or someone else answered: then there is no row to say it on.
    if (waiters().some((x) => x.key === w.key)) {
      problems.set(w.key, problem);
    } else toast(problem, { plain: true });
  }
  render();
}

/** `where` it is drawn: the bar and People can both offer the same thing, and focus stays in the one it was in. */
function press(w: Waiter, where: "bar" | "people", label: string, name: string, purpose: string, go: () => void, cls: string): HTMLElement {
  const b = focusKeyed(button(label, go, cls), `waiting ${where} ${name} ${w.key}`) as HTMLButtonElement;
  b.setAttribute("aria-label", name);
  b.disabled = answering.has(w.key);
  return withContext(b, controlContext(purpose, w.project));
}

const admit = (w: Waiter, where: "bar" | "people") => press(w, where, "Let in", `Let ${w.name} in`, `Let ${w.name} in to ${w.project.name}`, () => void answer(w, "admit"), "btn primary");
const said = (w: Waiter) => (problems.has(w.key) ? h("p", { class: "limit-problem", role: "alert" }, problems.get(w.key)!) : null);

// The bar is made again on every redraw, so screen readers hear of each person from one region that stays.
const live = document.body.appendChild(h("div", { class: "visually-hidden waiting-live", "aria-live": "polite" }));

/** The bar as last drawn, and from what: kept while that holds, so a redraw doesn't stop its scroll. */
let drawn: { from: string; bar: HTMLElement } | null = null;

/** The bar above every view while someone waits; null when no one does, or each was put away. */
export function waitingBar(): HTMLElement | null {
  const now = waiters().filter((w) => !putAway.has(w.key));
  const spoken = now.map((w) => `${w.name} is waiting to join ${w.project.name}.${w.returning ? ` ${REMOVED_BEFORE_NOTE}.` : ""}`).join(" ");
  if (live.textContent !== spoken) live.textContent = spoken;
  if (!now.length) return (drawn = null);
  const from = JSON.stringify(now.map((w) => [w.key, w.name, w.project.name, w.role, w.again, w.returning, photoAt(w.photo), answering.has(w.key), problems.get(w.key)]));
  if (drawn?.from === from) return drawn.bar;
  const bar = h(
    "div",
    { class: "limit-bar limit-info waiting-bar", role: "region", "aria-label": "Waiting to be let in" },
    ...now.flatMap((w) => [
      h("div", { class: "limit-moved" },
        memberAvatar(initials(w.name), w.name, photoAt(w.photo), null),
        h("span", {}, h("strong", {}, `${w.name} ${w.again ? "asked to join" : "is waiting to join"} ${w.project.name}${w.again ? " again" : ""}`), ` as ${w.role}. ${w.returning ? `${REMOVED_BEFORE_NOTE}. ` : ""}${w.again ? ASKED_AGAIN_CHECK : "Let them in if you know who they are: an invite link works for whoever opens it."}`),
        h("div", { class: "limit-moved-actions" },
          admit(w, "bar"),
          press(w, "bar", "Not now", `Not now: ${w.name}`, `Leave ${w.name} waiting to join ${w.project.name}`, () => {
            putAway.add(w.key);
            toast(`${w.name} is still waiting, at the top of People in ${w.project.name}.`, { plain: true });
            render();
          }, "btn"))),
      said(w),
    ]),
  );
  drawn = { from, bar };
  return bar;
}

/** The top of People: who waits in `p`, put away or not, with Let in and Remove. */
export function waitingList(p: Project): HTMLElement | null {
  const now = waitersIn(p);
  if (!now.length) return null;
  return h(
    "section",
    { class: "dir-waiting", "aria-label": "Waiting to be let in" },
    h("h2", {}, "Waiting to be let in"),
    h("ul", {}, ...now.map((w) => h("li", {},
      memberAvatar(initials(w.name), w.name, photoAt(w.photo), null),
      h("span", { class: "dir-waiting-name" }, h("strong", {}, w.name), h("span", { class: "muted" }, ` ${w.role}${w.returning ? ` · ${REMOVED_BEFORE_NOTE}` : ""}${w.again ? ` · ${ASKED_AGAIN_CHECK}` : ""}`)),
      admit(w, "people"),
      press(w, "people", "Remove", `Remove ${w.name}`, `Remove ${w.name} from ${p.name}`, () => void answer(w, "remove"), "btn"),
      said(w)))),
  );
}
