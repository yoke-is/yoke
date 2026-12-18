import { call, render } from "../app";
import { messageAuthor } from "../chat";
import { h } from "../dom";
import { isGuestIn } from "../role";
import { accountableFor, accountablePeople, type Member } from "../accountableLogic";
import type { ArciEntry } from "../arciPeople";
import { readBeadsAnswer, type Bead, type BeadsAnswer } from "../boardLogic";
import type { Project, UiError } from "../logic";
import { dayKey, level, shippedBy, weeksEnding, type PersonShipped } from "./shippingStatsLogic";

/** A year of weeks, as GitHub's contribution graph shows. */
export const WEEKS = 53;

export interface ShippingData {
  beads: Bead[];
  host: string;
  members: Member[];
  chosen: Record<string, ArciEntry>;
}
type Loaded = { value?: ShippingData; error?: boolean; request: number };
const projects = new Map<string, Loaded>();

async function load(p: Project, state: Loaded) {
  const request = ++state.request;
  try {
    const [answer, host, room, chosen] = await Promise.all([
      call<BeadsAnswer>("beads_list", { id: p.id, known: "" }),
      call<string>("host_name").catch(() => ""),
      call<{ members?: Member[] } | null>("room_view", { id: p.id }).catch(() => null),
      call<Record<string, ArciEntry> | null>("accountable_list", { id: p.id }).catch(() => null),
    ]);
    const beads = readBeadsAnswer(answer, null).beads ?? [];
    const members = Array.isArray(room?.members) ? room.members.filter((m) => typeof m?.name === "string") : [];
    if (request !== state.request) return;
    // The Mac always has an account name; "Host" only stands in if reading it failed.
    state.value = { beads, host: typeof host === "string" && host.trim() ? host : "Host", members, chosen: chosen && typeof chosen === "object" ? chosen : {} };
    state.error = false;
  } catch (e) {
    if (request !== state.request) return;
    // Refused before the swarm is ready: the app redraws once it is, and that draw reads again.
    if ((e as UiError | null)?.kind === "preparing" && !state.value) {
      if (projects.get(p.id) === state) projects.delete(p.id);
      return;
    }
    state.error = true;
  }
  render();
}

/** Read the project's tasks again, as the Deploy tab's Refresh does. */
export function reloadShipping(p: Project) {
  const state = projects.get(p.id);
  if (state) void load(p, state);
}

/** Why each task was closed stays on the host's Mac, so a guest's Deploy tab has no graph. With
 *  `only`, the graph of that one person, as their page in People shows it. */
export function shippingSection(p: Project, only?: string): HTMLElement | null {
  if (isGuestIn(p.id)) return null;
  let state = projects.get(p.id);
  if (!state) {
    state = { request: 0 };
    projects.set(p.id, state);
    const first = state;
    queueMicrotask(() => void load(p, first));
  }
  return shippingView(p.id, state.value, !!state.error, new Date(), only);
}

const shipped = (n: number) => `${n} shipped`;
const QUIET = "closed without naming a merge";
const tally = (p: PersonShipped) => `${shipped(p.total)} in the last year${p.closedTotal ? `, and ${p.closedTotal} more ${QUIET}` : ""}`;
const longDay = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
};

/** One person's year: a column a week, a square a day, shaded by how much shipped that day. */
function graph(person: PersonShipped, weeks: string[][], today: string): HTMLElement {
  const cells = weeks.flat().map((day) => {
    if (day > today) return h("span", { class: "ship-day ship-future", "aria-hidden": "true" });
    const n = person.days.get(day) ?? 0;
    const quiet = person.closed.get(day) ?? 0;
    const what = `${n ? shipped(n) : "Nothing shipped"}${quiet ? `; ${quiet} ${QUIET}` : ""}`;
    return h("span", { class: `ship-day ship-l${level(n, person.busiest)}${quiet && !n ? " ship-closed" : ""}`, title: `${what} on ${longDay(day)}`, "data-day": day, "data-count": String(n), ...(quiet ? { "data-closed": String(quiet) } : {}) });
  });
  const months = weeks.map((w, i) => {
    const first = w.find((d) => d.endsWith("-01"));
    const label = first ? new Date(`${first}T12:00:00`).toLocaleDateString(undefined, { month: "short" }) : "";
    return h("span", { class: "ship-month", style: `grid-column: ${i + 1}` }, label);
  });
  return h("div", { class: "ship-graph", style: `--weeks: ${weeks.length}` },
    h("div", { class: "ship-months", "aria-hidden": "true" }, ...months),
    h("div", { class: "ship-days", role: "img", "aria-label": `${person.name}: ${tally(person)}` }, ...cells));
}

/** Kept apart from loading so each state renders without a backend. With `only`, that person's
 *  row alone, listed even when they shipped nothing. */
export function shippingView(projectId: string, value: ShippingData | undefined, error: boolean, now = new Date(), only?: string): HTMLElement {
  const label = only === undefined ? "Shipped by person" : `Shipped by ${only}`;
  const head = [
    h("h3", {}, only === undefined ? "Shipped by person" : "Shipped"),
    h("p", {}, only === undefined
      ? "Tasks each person was Accountable for, on the day they closed with a merge, release or live deploy named in the closing. A task closed without naming one, often just \"Closed\", isn't counted as shipped: an outlined square shows the day. Each person's darkest square is their busiest day."
      : `Tasks ${only} was Accountable for in this project, on the day they closed with a merge, release or live deploy named in the closing. A task closed without naming one, often just "Closed", isn't counted as shipped: an outlined square shows the day. The darkest square is their busiest day.`),
  ];
  if (!value) {
    return h("section", { class: "ship-stats", "aria-label": label, "data-project": projectId }, ...head,
      error ? h("p", { role: "alert" }, only === undefined ? "Couldn't read this project's tasks. Press Refresh to try again." : "Couldn't read this project's tasks.") : h("p", { role: "status" }, "Reading tasks…"));
  }
  const stale = error ? h("p", { role: "alert" }, "Couldn't read this project's tasks again. Showing the last read.") : null;
  const weeks = weeksEnding(now, WEEKS);
  const people = accountablePeople(value.host, value.members);
  const byId = new Map(value.beads.map((b) => [b.id, b]));
  const author = (id: string) => messageAuthor(projectId, id);
  const all = shippedBy(value.beads, (b) => accountableFor(b, byId, value.chosen, people, value.host, author).name, weeks.flat(), only === undefined ? people : [...people, only]);
  const rows = only === undefined ? all : all.filter((r) => r.name.trim().toLowerCase() === only.trim().toLowerCase());
  const today = dayKey(now);
  const legend = h("div", { class: "ship-legend", "aria-hidden": "true" }, "Less",
    ...[0, 1, 2, 3, 4].map((l) => h("span", { class: `ship-day ship-l${l}` })), "More",
    h("span", { class: "ship-day ship-l0 ship-closed ship-legend-gap" }), "Closed without naming a merge");
  return h("section", { class: "ship-stats", "aria-label": label, "data-project": projectId }, ...head, stale,
    rows.some((r) => r.total || r.closedTotal) ? null : h("p", {}, "Nothing shipped in the last year yet."),
    h("ul", {}, ...rows.map((r) => h("li", { "data-person": r.name },
      h("div", { class: "ship-person" }, h("strong", {}, r.name), h("span", {}, tally(r))),
      graph(r, weeks, today)))),
    legend);
}
