import { call, render, select, setMode, setView, state } from "../app";
import { chat } from "../chat";
import type { Project } from "../logic";
import { listsPrompts, prompts, realPrompts } from "../agentPrompts";
import { promptCards } from "./promptCard";
import type { AgentPrompt } from "../promptLogic";
import { h } from "../dom";
import { connectionsRunning } from "../stopSignal";
import { splitBeadIds } from "../thread";
import { beadChip } from "./beadChip";
import { priorityIcon } from "./chiclet";
import { byPriority, type Priority } from "../inboxPriority";
import { markdown } from "./markdownView";
import { tellAboutTask } from "../attention";
import { leaveInboxFor } from "./inboxArrival";
import { beadKind, inboxKindIcon } from "./inboxKind";
import { KEEP_SHOWN, ONLY_YOU_TITLE, needsDisclosure } from "./needsDisclosure";
import { roleIn } from "../role";
import { isDismissed } from "../inboxDismissed";
import type { DismissItem } from "../inboxDismissLogic";
import { dismissButton, dismissedNote } from "./inboxDismiss";
import { checklistItem, promptItem, taskItem } from "./inboxItems";

export interface HandsItem { id: string; project: string; source: string; need: { title: string; steps: string[] }; done: boolean; active: boolean; settled?: string | null; task?: string | null }
interface Snapshot { items: HandsItem[]; problem?: string | null }
interface TaskWarning { project: string; title: string; body: string }
let snapshot: Snapshot = { items: [] };
/** Whether the checklist has been read since launch. */
let read = false;
export const handsRead = () => read;
let loading = false, refreshing = false, version = 0, loadedAt = -Infinity, error = "";
const pending = () => snapshot.items.filter(i => i.active && !i.done);
/** The Inbox's own name for a checklist item, to dismiss it by. One from a reply that names a task
 *  asks what that task's item asks (`same_ask` in src-tauri/src/hands.rs), so it goes with it. */
const itemOf = (i: HandsItem): DismissItem => {
  const task = taskOf(i) ?? (i.task ? snapshot.items.map(x => (x.project === i.project ? taskOf(x) : null)).find(id => id?.endsWith(`-${i.task}`)) : null);
  return task ? taskItem(i.project, task, i.need.title) : checklistItem(i);
};
/** The checklist items that wait and weren't dismissed. */
const listedItems = () => pending().filter(i => !isDismissed(itemOf(i)));
/** The prompts the Inbox lists: those the person hasn't dismissed there. */
const listedPrompts = (p: Project) => realPrompts(p.id).filter(ask => !isDismissed(promptItem(p, ask)));
/** Whether a project's on-screen choices are listed: one waits, or just closed and holds its place. An
 *  optional tip shows beside those and never alone. */
const listsChoices = (p: Project) => listsPrompts(p.id) && (listedPrompts(p).length > 0 || (prompts.closed.get(p.id) ?? []).some(ask => !isDismissed(promptItem(p, ask))));

/** What only the person can do, for the Inbox's count: checklist items and agents' open on-screen choices,
 *  without those dismissed there. */
export function handsCount(): number {
  return state.role === "host" ? listedItems().length + state.projects.reduce((n, p) => n + listedPrompts(p).length, 0) : 0;
}

/** Everything of the person's own to do that waits, dismissed or not. */
export function handsItems(): DismissItem[] {
  return state.role === "host" ? [...pending().map(itemOf), ...state.projects.flatMap(p => realPrompts(p.id).map(ask => promptItem(p, ask)))] : [];
}

/** The checklist items that are off the list without a dismissal: Yoke found them settled, or an
 *  earlier version's Mark handled took them off. Each can be put back like a dismissed one. */
export function handledItems(): DismissItem[] {
  return state.role === "host" ? snapshot.items.filter(i => i.active && i.done).map(i => ({ ...itemOf(i), why: i.settled ? `Yoke took this off: ${i.settled}` : undefined, release: () => release(i) })) : [];
}

/** The tasks in `project` that a checklist item already stands for, so the Inbox lists and counts
 *  each of them once, with its steps. One that is off the list stays out of the Needs you rows too:
 *  what it asks is dealt with. */
export function handsTaskIds(project: string): Set<string> {
  // The backend names a task's item `task/<project id>/<task id>` (src-tauri/src/hands.rs).
  const prefix = `task/${project}/`;
  return new Set(snapshot.items.filter(i => i.active && i.source.startsWith(prefix)).map(i => i.source.slice(prefix.length)));
}

/** Those of them that are off the list without a dismissal (`handledItems`). */
export function handledTaskIds(project: string): Set<string> {
  const waiting = new Set(pending().map(i => i.source));
  return new Set([...handsTaskIds(project)].filter(id => !waiting.has(`task/${project}/${id}`)));
}

export async function refreshHands(force = false) {
  if (state.role !== "host" || loading || (!force && Date.now() - loadedAt < 30_000)) return;
  loading = true;
  loadedAt = Date.now();
  const requestedAt = version;
  const before = JSON.stringify([snapshot, error]);
  try {
    const next = await call<Snapshot>("hands_list");
    if (!next || !Array.isArray(next.items)) throw new Error("Invalid checklist");
    if (requestedAt === version) { snapshot = next; read = true; error = next.problem ?? ""; }
  }
  catch { if (requestedAt === version) error = "Your checklist couldn't be fully checked. Try again shortly."; }
  finally {
    loading = false;
    if (before !== JSON.stringify([snapshot, error])) render();
  }
  if (requestedAt !== version) return;
  if (!refreshing && connectionsRunning() && state.role === "host") {
    refreshing = true;
    const scanVersion = version;
    void call<Snapshot & { warnings?: TaskWarning[] }>("hands_refresh").then(next => {
      if (state.role !== "host" || !next || !Array.isArray(next.items)) return;
      const { warnings = [], ...checked } = next;
      if (connectionsRunning()) {
        for (const { project, title, body } of warnings) tellAboutTask(project, title, body);
      }
      if (scanVersion !== version) return;
      const changed = JSON.stringify(snapshot) !== JSON.stringify(checked);
      snapshot = checked; error = checked.problem ?? "";
      if (changed) render();
    }).catch(() => { if (scanVersion === version) { error = "Some tasks couldn't be checked yet."; render(); } }).finally(() => { refreshing = false; });
  }
}

/** Lists an item again that Yoke, or an earlier version's Mark handled, took off. */
async function release(item: HandsItem) {
  version++;
  try {
    const next = await call<Snapshot>("hands_set_done", { id: item.id, done: false });
    if (!next || !Array.isArray(next.items)) throw new Error("Invalid checklist");
    snapshot = next; error = next.problem ?? "";
  } catch { error = "That change wasn't saved. Try again."; }
  version++;
  render();
}

/** Leaves the Inbox for a project, as opening anything from it does. */
function goTo(project: string) {
  leaveInboxFor(project);
  setMode({ kind: "view" });
  select(project);
}

/** The task a checklist item stands for, if any. */
const taskOf = (item: HandsItem) => (item.source.startsWith("task/") ? item.source.split("/").at(-1) ?? null : null);

/** One checklist item: its title, its task, its project, its steps, and Dismiss. */
function handsRow(item: HandsItem, p: Priority, at?: string): HTMLElement {
  const project = state.projects.find(x => x.id === item.project)?.name ?? "Project";
  const beforeOpen = () => goTo(item.project);
  const task = taskOf(item);
  const decorate = (text: string) => splitBeadIds(text, chat.beadIds.get(item.project) ?? new Set()).map(run => run.bead ? beadChip(run.text, item.project, { beforeOpen }) : run.text);
  // A task's item is that task (or epic); any other came from a message in the chat.
  const kind = task ? beadKind(item.project, task) : "chat";
  return h("li", { "data-hands-id": item.id }, h("h3", {}, inboxKindIcon(kind), priorityIcon(p), " ", item.need.title), task ? beadChip(task, item.project, { beforeOpen }) : null, h("p", { class: "muted" }, project), h("ol", {}, ...item.need.steps.map(step => h("li", {}, ...markdown(step, decorate, undefined, `hands:${item.id}`, undefined, item.project)))), dismissButton(itemOf(item), at));
}

/** What only the host can do in one project, as the Inbox lists it there: each checklist
 *  item, P0 first, then each agent's open on-screen choice. Empty for an invited person. */
export function handsIn(project: string, priority: (task: string | null) => Priority): HTMLElement[] {
  if (roleIn(project) !== "host") return [];
  void refreshHands();
  const rows = byPriority(listedItems().filter(i => i.project === project), i => priority(taskOf(i))).map(item => handsRow(item, priority(taskOf(item)), project));
  const p = state.projects.find(x => x.id === project);
  const live = p && listsChoices(p) ? [h("div", { class: "hands-live" }, ...eachQuestion(p, promptCards(p, () => setView("chat")), (ask, el) => (isDismissed(promptItem(p, ask)) ? null : el)))] : [];
  const note = dismissedNote(project);
  return [...(note ? [note] : []), ...(rows.length ? [h("ul", { class: "hands-list" }, ...rows)] : []), ...(error ? [h("p", { class: "notice", role: "status" }, error)] : []), ...live];
}

/** `p`'s prompt cards, with `each` changing a question's card or dropping it (null). Tips and the note stay. */
function eachQuestion(p: Project, cards: HTMLElement[], each: (ask: AgentPrompt, el: HTMLElement) => HTMLElement | null): HTMLElement[] {
  if (!cards.length) return cards;
  const asks = [...(prompts.open.get(p.id) ?? []), ...(prompts.closed.get(p.id) ?? [])];
  return cards.flatMap((el) => {
    const ask = asks.find((x) => x.id === el.dataset.ask);
    return ask && !ask.optional ? each(ask, el) ?? [] : el;
  });
}

/** The Inbox's section of what only the person can do: each checklist item with its steps, and each agent's open on-screen choice, answerable here.
 *  Only the items `keep` keeps (by project, and the task an item stands for) are listed, each with
 *  its task's priority, P0 first. An agent's live choice waits on an
 *  answer and has no priority, so only `keepLive` (the project filter) can hide it. A task the Inbox
 *  lists `elsewhere` isn't listed here too. */
export function handsSection(keep: (project: string, task: string | null) => boolean = () => true, priority: (project: string, task: string | null) => Priority = () => null, keepLive: (project: string) => boolean = () => true, elsewhere: (project: string, task: string) => boolean = () => false): HTMLElement | null {
  if (state.role !== "host") return null;
  void refreshHands();
  const active = listedItems().filter(i => {
    const task = taskOf(i);
    return keep(i.project, task) && (!task || !elsewhere(i.project, task));
  });
  const rows = byPriority(active, i => priority(i.project, taskOf(i))).map(item => handsRow(item, priority(item.project, taskOf(item))));
  const live = state.projects.flatMap(p => {
    // One that just closed holds its place here too, with nothing left to dismiss.
    if (!listsChoices(p) || !keepLive(p.id)) return [];
    const cards = eachQuestion(p, promptCards(p, () => { goTo(p.id); setView("chat"); }), (ask, el) => {
      const item = promptItem(p, ask);
      if (isDismissed(item)) return null;
      if (!el.classList.contains("closed")) el.append(dismissButton(item));
      return el;
    });
    return cards.length ? [h("div", { class: "hands-live" }, h("h3", {}, inboxKindIcon("chat"), p.name), ...cards)] : [];
  });
  // Left out of the Inbox while there is nothing in it to show, the filter's hidden items included.
  if (!rows.length && !live.length && !error) return null;
  // The count is what the filter shows.
  const n = active.length + state.projects.reduce((k, p) => k + (keepLive(p.id) ? listedPrompts(p).length : 0), 0);
  return needsDisclosure("inbox", ONLY_YOU_TITLE, { class: "inbox-section hands" },
    h("h2", {}, ONLY_YOU_TITLE, n ? h("span", { class: "inbox-count" }, String(n)) : null),
    ...(error ? [h("p", { class: `notice ${KEEP_SHOWN}`, role: "status" }, error)] : []),
    ...(rows.length ? [h("p", { class: "muted" }, "Dismiss an item once you've done its steps; Undo puts it back."), h("ul", { class: "hands-list" }, ...rows)] : []),
    ...(snapshot.items.some(i => i.active && i.source.startsWith("task/")) ? [h("p", { class: "muted" }, "A task you close on the Board, or take the needs-you label off, usually leaves this list within about 2 minutes.")] : []),
    ...live);
}

/** Cached items are read separately from the bounded source sweep. */
export function startHandsPolling() { void refreshHands(); setInterval(() => void refreshHands(), 30_000); }
