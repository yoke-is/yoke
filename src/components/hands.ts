import { call, inboxShown, render, select, setMode, setView, state } from "../app";
import { chat } from "../chat";
import { listsPrompts, realPrompts, waitingAgents } from "../agentPrompts";
import { promptCards } from "./promptCard";
import { button, focusKeyed, h, type Child } from "../dom";
import { connectionsRunning } from "../stopSignal";
import { splitBeadIds } from "../thread";
import { beadChip } from "./beadChip";
import { openInboxTask, opensInboxTask, openProjectTask } from "./chatTaskPanel";
import { priorityIcon } from "./chiclet";
import { byPriority, type Priority } from "../inboxPriority";
import { markdown } from "./markdownView";
import { tellAboutTask } from "../attention";
import { leaveInboxFor } from "./inboxArrival";
import { beadKind, inboxKindIcon } from "./inboxKind";
import { KEEP_SHOWN, ONLY_YOU_TITLE, needsDisclosure } from "./needsDisclosure";
import { roleIn } from "../role";
import { askOf } from "./mergeApprovals";
import { offerUndo, type Handled } from "./inboxHandled";
import type { Project } from "../logic";

export interface HandsItem { id: string; project: string; source: string; need: { title: string; steps: string[] }; done: boolean; active: boolean; settled?: string | null; ask?: string | null; handled_at?: number | null; todo?: string | null }
interface Snapshot { items: HandsItem[]; problem?: string | null }
interface TaskWarning { project: string; title: string; body: string }
let snapshot: Snapshot = { items: [] };
let loading = false, refreshing = false, saving = false, version = 0, loadedAt = -Infinity, error = "";
const NOT_SAVED = "That change wasn't saved. Try again.";
const pending = () => snapshot.items.filter(i => i.active && !i.done);
const screenCount = () => state.projects.reduce((n, p) => n + realPrompts(p.id).length, 0);

/** What only the person can do, for the Inbox's count: unhandled checklist items and agents' open on-screen choices. */
export function handsCount(): number {
  return state.role === "host" ? pending().length + screenCount() : 0;
}

/** Whether an item's task now asks something other than the item is about. */
const reasked = (i: HandsItem) => {
  const task = taskOf(i);
  const now = task ? askOf(i.project, task) : undefined;
  return now !== undefined && typeof i.ask === "string" && now !== i.ask;
};

/** The items marked handled that still ask only that, for the Inbox's Handled list. */
const handled = () => snapshot.items.filter(i => i.active && i.done && !reasked(i));

export function handledHands(): Handled[] {
  if (state.role !== "host") return [];
  // A gone project's items leave at the backend's next sweep; its merge approvals are listed as such.
  return handled().filter(i => state.projects.some(p => p.id === i.project)).map(i => ({ key: `hands ${i.id}`, title: i.need.title, where: projectNamed(i.project), why: i.settled ?? undefined, at: i.handled_at ?? undefined, putBack: () => setDone(i) }));
}

/** When this window opened: stands in for the time of an item marked handled before that was kept. */
const OPENED = Date.now();

/** When the person dealt with what this task asks now; undefined while they haven't. */
export function taskHandledAt(project: string, task: string): number | undefined {
  const item = handled().find(i => i.source === `task/${project}/${task}`);
  return item && (item.handled_at ?? OPENED);
}

/** The tasks in `project` that a checklist item already stands for, so the Inbox lists and counts
 *  each of them once, with its steps. One marked handled stays out of the Needs you rows too, until
 *  it asks something new. */
export function handsTaskIds(project: string): Set<string> {
  // The backend names a task's item `task/<project id>/<task id>` (src-tauri/src/hands.rs).
  const prefix = `task/${project}/`;
  return new Set([...pending(), ...handled()].filter(i => i.source.startsWith(prefix)).map(i => i.source.slice(prefix.length)));
}

/** Marks handled the unhandled checklist item that stands for what this task asks now; null when
 *  there is none. */
export function markTaskHandled(project: string, task: string): (() => void) | null {
  const item = pending().find(i => i.source === `task/${project}/${task}` && !reasked(i));
  return item ? () => void setDone(item) : null;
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
    if (requestedAt === version) { snapshot = next; error = next.problem ?? ""; }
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

async function setDone(item: HandsItem) {
  if (saving) return;
  saving = true; version++; render();
  try {
    const next = await call<Snapshot>("hands_set_done", { id: item.id, done: !item.done });
    if (!next || !Array.isArray(next.items)) throw new Error("Invalid checklist");
    snapshot = next; error = next.problem ?? "";
    if (!item.done) offerUndo(`hands ${item.id}`);
  } catch {
    error = NOT_SAVED;
    queueMicrotask(() => document.querySelector<HTMLButtonElement>(`[data-hands-id="${CSS.escape(item.id)}"] > button`)?.focus());
  }
  version++; saving = false;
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

const projectNamed = (id: string) => state.projects.find(x => x.id === id)?.name ?? "Project";

/** What the Inbox adds to an item that stands for a task: what it waits on around its steps, with Approve, and the card
 *  the item opens. */
export interface TaskAsks {
  ask: (project: string, task: string, say: (text: string, part: string) => Child[], steps: HTMLElement) => HTMLElement | null;
  open: (project: string, task: string) => void;
}

/** One checklist item: its title, its task, its project, its steps, and Mark handled. */
function handsRow(item: HandsItem, p: Priority, asks?: TaskAsks): HTMLElement {
  const inInbox = inboxShown();
  const task = taskOf(item);
  const decorate = (text: string) => splitBeadIds(text, chat.beadIds.get(item.project) ?? new Set()).map(run => run.bead ? beadChip(run.text, item.project, { inInbox }) : run.text);
  const title = task ? opensInboxTask(button(item.need.title, () => (asks?.open ?? (inInbox ? openInboxTask : openProjectTask))(item.project, task, title as HTMLElement), "task-open"), item.project, task) : item.need.title;
  const say = (text: string, part: string) => markdown(text, decorate, undefined, `hands:${item.id}:${part}`, undefined, item.project);
  // A task's item is that task (or epic); any other came from a message in the chat.
  const kind = task ? beadKind(item.project, task) : "chat";
  const steps = h("ol", {}, ...item.need.steps.map(step => h("li", {}, ...markdown(step, decorate, undefined, `hands:${item.id}`, undefined, item.project))));
  const row = h("li", { "data-hands-id": item.id }, h("h3", {}, inboxKindIcon(kind), priorityIcon(p), " ", title), task ? beadChip(task, item.project, { inInbox }) : null, h("p", { class: "muted" }, projectNamed(item.project)), item.todo ? h("p", { class: "hands-todo" }, `What to do: ${item.todo}`) : null, (task ? asks?.ask(item.project, task, say, steps) : null) ?? steps, Object.assign(focusKeyed(button("Mark handled", () => void setDone(item)), `inbox-handle hands ${item.id}`), { disabled: saving }));
  if (task && asks) {
    // The whole item opens it, as the other rows do; its title is the control the keyboard reaches.
    row.classList.add("opens");
    row.addEventListener("click", (e) => {
      if (!(e.target as Element).closest("button, a, input, summary, .hands-ask-actions") && !getSelection()?.toString()) (title as HTMLElement).click();
    });
  }
  return row;
}

/** How many things only the host can do wait in `project`: its unhandled checklist items, less those
 *  that stand for a task in `listed`, and its agents' open on-screen choices. */
export function handsWaiting(project: Project, listed: ReadonlySet<string>): number {
  if (roleIn(project.id) !== "host") return 0;
  void refreshHands();
  return pending().filter(i => i.project === project.id && !listed.has(taskOf(i) ?? "")).length + waitingAgents(project).length;
}

/** Why that count may be short, when the checklist couldn't be fully read; else empty. */
export const handsProblem = (): string => (error === NOT_SAVED ? "" : error);

/** What only the host can do in one project, as the Inbox lists it there: each unhandled checklist
 *  item, P0 first, then each agent's open on-screen choice. Empty for an invited person. */
export function handsIn(project: string, priority: (task: string | null) => Priority): HTMLElement[] {
  if (roleIn(project) !== "host") return [];
  void refreshHands();
  const rows = byPriority(pending().filter(i => i.project === project), i => priority(taskOf(i))).map(item => handsRow(item, priority(taskOf(item))));
  const p = state.projects.find(x => x.id === project);
  const live = p && listsPrompts(p.id) ? [h("div", { class: "hands-live" }, ...promptCards(p, () => setView("chat")))] : [];
  return [...(rows.length ? [h("ul", { class: "hands-list" }, ...rows)] : []), ...(error ? [h("p", { class: "notice", role: "status" }, error)] : []), ...live];
}

/** The Inbox's section of what only the person can do: each checklist item with its steps and
 *  Mark handled, which moves it to the Handled list, and each agent's open on-screen choice,
 *  answerable here.
 *  Only the items `keep` keeps (by project, and the task an item stands for) are listed, each with
 *  its task's priority, P0 first. An agent's live choice waits on an
 *  answer and has no priority, so only `keepLive` (the project filter) can hide it. A task the Inbox
 *  lists `elsewhere` isn't listed here too. */
export function handsSection(keep: (project: string, task: string | null) => boolean = () => true, priority: (project: string, task: string | null) => Priority = () => null, keepLive: (project: string) => boolean = () => true, elsewhere: (project: string, task: string) => boolean = () => false, asks?: TaskAsks): HTMLElement | null {
  if (state.role !== "host") return null;
  void refreshHands();
  const active = pending().filter(i => {
    const task = taskOf(i);
    return keep(i.project, task) && (!task || !elsewhere(i.project, task));
  });
  const rows = byPriority(active, i => priority(i.project, taskOf(i))).map(item => handsRow(item, priority(item.project, taskOf(item)), asks));
  const live = state.projects.flatMap(p => listsPrompts(p.id) && keepLive(p.id) ? [h("div", { class: "hands-live" }, h("h3", {}, inboxKindIcon("chat"), p.name), ...promptCards(p, () => { goTo(p.id); setView("chat"); }))] : []);
  // Left out of the Inbox while there is nothing in it to show, the filter's hidden items included.
  if (!rows.length && !live.length && !error) return null;
  // The count is what the filter shows.
  const n = active.length + state.projects.reduce((k, p) => k + (keepLive(p.id) ? realPrompts(p.id).length : 0), 0);
  return needsDisclosure("inbox", ONLY_YOU_TITLE, { class: "inbox-section hands" },
    h("h2", {}, ONLY_YOU_TITLE, n ? h("span", { class: "inbox-count" }, String(n)) : null),
    ...(error ? [h("p", { class: `notice ${KEEP_SHOWN}`, role: "status" }, error)] : []),
    ...(rows.length ? [h("p", { class: "muted" }, "Mark an item handled once you've done its steps. It moves to Handled, where you can put it back."), h("ul", { class: "hands-list" }, ...rows)] : []),
    ...(active.some(i => i.source.startsWith("task/")) ? [h("p", { class: "muted" }, "A task you close on the Board, or take the needs-you label off, usually leaves this list within about 2 minutes.")] : []),
    ...live);
}

/** Cached items are read separately from the bounded source sweep. */
export function startHandsPolling() { void refreshHands(); setInterval(() => void refreshHands(), 30_000); }
