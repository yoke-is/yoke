import { call, inboxShown, render, select, setMode, setView, state } from "../app";
import { chat } from "../chat";
import { listsPrompts, realPrompts, waitingAgents } from "../agentPrompts";
import { promptCards } from "./promptCard";
import { button, h, type Child } from "../dom";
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
import type { Project } from "../logic";

export interface HandsItem { id: string; project: string; source: string; need: { title: string; steps: string[] }; done: boolean; active: boolean; settled?: string | null; todo?: string | null }
interface TaskProblem { project: string; task: string; text: string }
interface Snapshot { items: HandsItem[]; problem?: string | null; task_problems?: TaskProblem[] }
interface TaskWarning { project: string; title: string; body: string }
let snapshot: Snapshot = { items: [] };
let known = false, readFailureLogged = false;
/** An unread checklist is unknown, rather than proof that nothing waits. */
export const handsReadKnown = () => state.role !== "host" || known;
function logReadFailure() {
  if (!readFailureLogged) console.warn("Could not read the checklist; the automatic poll will retry.");
  readFailureLogged = true;
}
let loading = false, refreshing = false, saving = false, version = 0, loadedAt = -Infinity, error = "";
const NOT_SAVED = "That change wasn't saved. Try again.";
const savedProblem = (next: Snapshot) => next.task_problems?.length ? "" : next.problem ?? "";
const taskProblems = (keep: (project: string, task: string) => boolean) => (snapshot.task_problems ?? []).filter(p => keep(p.project, p.task));
const problemIn = (project?: string) => [error, ...taskProblems(p => project === undefined || p === project).map(p => p.text)].filter(Boolean).join(" ");
const pending = () => snapshot.items.filter(i => i.active && !i.done);
const screenCount = () => state.projects.reduce((n, p) => n + realPrompts(p.id).length, 0);

/** What only the person can do, for the Inbox's count: unhandled checklist items and agents' open on-screen choices. */
export function handsCount(): number {
  return state.role === "host" ? pending().length + screenCount() : 0;
}

/** The tasks in `project` that a checklist item already stands for, so the Inbox lists and counts
 *  each of them once, with its steps. One marked handled stays out of the Needs you rows too: the
 *  person already dealt with what it asks, unless a newer reviewed action points back to the task. */
export function handsTaskIds(project: string): Set<string> {
  // The backend names a task's item `task/<project id>/<task id>` (src-tauri/src/hands.rs).
  const prefix = `task/${project}/`;
  const renewed = new Set(taskProblems(p => p === project).map(p => p.task));
  return new Set(snapshot.items.filter(i => i.active && i.source.startsWith(prefix) && (!i.done || !renewed.has(i.source.slice(prefix.length)))).map(i => i.source.slice(prefix.length)));
}

/** Those of them the person marked handled: listed only under Only you can do, for its Undo. */
export function handledTaskIds(project: string): Set<string> {
  const waiting = new Set(pending().map(i => i.source));
  return new Set([...handsTaskIds(project)].filter(id => !waiting.has(`task/${project}/${id}`)));
}

/** Marks handled the unhandled checklist item that stands for this task; null when there is none. */
export function markTaskHandled(project: string, task: string): (() => void) | null {
  const item = pending().find(i => i.source === `task/${project}/${task}`);
  return item ? () => void setDone(item) : null;
}

export async function refreshHands(force = false) {
  if (state.role !== "host" || loading || (!force && Date.now() - loadedAt < 30_000)) return;
  loading = true;
  loadedAt = Date.now();
  const requestedAt = version;
  const before = JSON.stringify([snapshot, error, known]);
  try {
    const next = await call<Snapshot>("hands_list");
    if (!next || !Array.isArray(next.items)) throw new Error("Invalid checklist");
    if (requestedAt === version) { snapshot = next; error = savedProblem(next); known = true; readFailureLogged = false; }
  }
  catch { logReadFailure(); /* Keep the last known work while the automatic read is retried. */ }
  finally {
    loading = false;
    if (before !== JSON.stringify([snapshot, error, known])) render();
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
      const changed = !known || JSON.stringify(snapshot) !== JSON.stringify(checked);
      snapshot = checked; error = savedProblem(checked); known = true; readFailureLogged = false;
      if (changed) render();
    }).catch(() => { logReadFailure(); /* The next poll retries; no action is needed from the person. */ }).finally(() => { refreshing = false; });
  }
}

async function setDone(item: HandsItem) {
  if (saving) return;
  saving = true; version++; render();
  try {
    const next = await call<Snapshot>("hands_set_done", { id: item.id, done: !item.done });
    if (!next || !Array.isArray(next.items)) throw new Error("Invalid checklist");
    snapshot = next; error = savedProblem(next);
  } catch { error = NOT_SAVED; }
  version++; saving = false;
  render();
  queueMicrotask(() => document.querySelector<HTMLButtonElement>(`[data-hands-id="${CSS.escape(item.id)}"] > button`)?.focus());
}

/** Leaves the Inbox for a project, as opening anything from it does. */
function goTo(project: string) {
  leaveInboxFor(project);
  setMode({ kind: "view" });
  select(project);
}

/** The task a checklist item stands for, if any. */
const taskOf = (item: HandsItem) => (item.source.startsWith("task/") ? item.source.split("/").at(-1) ?? null : null);

/** What the Inbox adds to an item that stands for a task: what it waits on around its steps, with Approve, and the card
 *  the item opens. */
export interface TaskAsks {
  ask: (project: string, task: string, say: (text: string, part: string) => Child[], steps: HTMLElement) => HTMLElement | null;
  open: (project: string, task: string) => void;
}

/** One checklist item: its title, its task, its project, its steps, and Mark handled (Undo puts it back). */
function handsRow(item: HandsItem, p: Priority, asks?: TaskAsks): HTMLElement {
  const project = state.projects.find(x => x.id === item.project)?.name ?? "Project";
  const inInbox = inboxShown();
  const task = taskOf(item);
  const decorate = (text: string) => splitBeadIds(text, chat.beadIds.get(item.project) ?? new Set()).map(run => run.bead ? beadChip(run.text, item.project, { inInbox }) : run.text);
  const title = task ? opensInboxTask(button(item.need.title, () => (asks?.open ?? (inInbox ? openInboxTask : openProjectTask))(item.project, task, title as HTMLElement), "task-open"), item.project, task) : item.need.title;
  const say = (text: string, part: string) => markdown(text, decorate, undefined, `hands:${item.id}:${part}`, undefined, item.project);
  // A task's item is that task (or epic); any other came from a message in the chat.
  const kind = task ? beadKind(item.project, task) : "chat";
  const steps = h("ol", {}, ...item.need.steps.map(step => h("li", {}, ...markdown(step, decorate, undefined, `hands:${item.id}`, undefined, item.project))));
  const row = h("li", { "data-hands-id": item.id, class: item.done ? "handled" : "" }, h("h3", {}, inboxKindIcon(kind), priorityIcon(p), " ", title), task ? beadChip(task, item.project, { inInbox }) : null, h("p", { class: "muted" }, project), item.done && item.settled ? h("p", { class: "muted hands-settled" }, `Yoke marked this handled: ${item.settled}`) : null, !item.done && item.todo ? h("p", { class: "hands-todo" }, `What to do: ${item.todo}`) : null, (task && !item.done ? asks?.ask(item.project, task, say, steps) : null) ?? steps, Object.assign(button(item.done ? "Undo" : "Mark handled", () => void setDone(item)), { disabled: saving }));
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

/** A reviewed task whose human-only steps need opening on the task itself; else empty. */
export const handsProblem = (project?: string): string => (error === NOT_SAVED ? taskProblems(p => project === undefined || p === project).map(p => p.text).join(" ") : problemIn(project));

/** What only the host can do in one project, as the Inbox lists it there: each unhandled checklist
 *  item, P0 first, then each agent's open on-screen choice. Empty for an invited person. */
export function handsIn(project: string, priority: (task: string | null) => Priority): HTMLElement[] {
  if (roleIn(project) !== "host") return [];
  void refreshHands();
  const problem = problemIn(project);
  const rows = byPriority(pending().filter(i => i.project === project), i => priority(taskOf(i))).map(item => handsRow(item, priority(taskOf(item))));
  const p = state.projects.find(x => x.id === project);
  const live = p && listsPrompts(p.id) ? [h("div", { class: "hands-live" }, ...promptCards(p, () => setView("chat")))] : [];
  return [...(rows.length ? [h("ul", { class: "hands-list" }, ...rows)] : []), ...(problem ? [h("p", { class: "notice", role: "status" }, problem)] : []), ...live];
}

/** The Inbox's section of what only the person can do: each checklist item with its steps and
 *  Mark handled (Undo puts it back), and each agent's open on-screen choice, answerable here.
 *  Only the items `keep` keeps (by project, and the task an item stands for) are listed, each with
 *  its task's priority, P0 first and handled ones last. An agent's live choice waits on an
 *  answer and has no priority, so only `keepLive` (the project filter) can hide it. A task the Inbox
 *  lists `elsewhere` comes here only once handled, with its Undo. */
export function handsSection(keep: (project: string, task: string | null) => boolean = () => true, priority: (project: string, task: string | null) => Priority = () => null, keepLive: (project: string) => boolean = () => true, elsewhere: (project: string, task: string) => boolean = () => false, asks?: TaskAsks): HTMLElement | null {
  if (state.role !== "host") return null;
  void refreshHands();
  const active = snapshot.items.filter(i => {
    const task = taskOf(i);
    return i.active && keep(i.project, task) && (i.done || !task || !elsewhere(i.project, task));
  });
  const rows = byPriority(active, i => priority(i.project, taskOf(i))).sort((a, b) => Number(a.done) - Number(b.done)).map(item => handsRow(item, priority(item.project, taskOf(item)), asks));
  const live = state.projects.flatMap(p => listsPrompts(p.id) && keepLive(p.id) ? [h("div", { class: "hands-live" }, h("h3", {}, inboxKindIcon("chat"), p.name), ...promptCards(p, () => { goTo(p.id); setView("chat"); }))] : []);
  const tasks = taskProblems(keep);
  const problem = [error, ...tasks.map(p => p.text)].filter(Boolean).join(" ");
  // Left out of the Inbox while there is nothing in it to show, the filter's hidden items included.
  if (!rows.length && !live.length && !problem) return null;
  // The count is what the filter shows.
  const n = active.filter(i => !i.done).length + state.projects.reduce((k, p) => k + (keepLive(p.id) ? realPrompts(p.id).length : 0), 0);
  return needsDisclosure("inbox", ONLY_YOU_TITLE, { class: "inbox-section hands" },
    h("h2", {}, ONLY_YOU_TITLE, n ? h("span", { class: "inbox-count" }, String(n)) : null),
    ...(problem ? [h("p", { class: `notice ${KEEP_SHOWN}`, role: "status" }, problem)] : []),
    ...(rows.length ? [h("p", { class: "muted" }, "Mark an item handled once you've done its steps; Undo puts it back."), h("ul", { class: "hands-list" }, ...rows)] : []),
    ...(snapshot.items.some(i => i.active && i.source.startsWith("task/")) ? [h("p", { class: "muted" }, "A task you close on the Board, or take the needs-you label off, usually leaves this list within about 2 minutes.")] : []),
    ...live);
}

/** Cached items are read separately from the bounded source sweep. */
export function startHandsPolling() { void refreshHands(); setInterval(() => void refreshHands(), 30_000); }
