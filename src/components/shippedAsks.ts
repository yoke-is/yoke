/** The Inbox's "Your ask is out. Did it work?": one line for each of the host's asks once every pull
 *  request of its tasks is in production. Works says so on the task; Not yet reopens the task with
 *  the host's note. Both are comments and changes on the task, and both have an Undo. */
import { call, render, state } from "../app";
import { firstLine } from "../attention";
import { commentTicket, type Bead } from "../boardLogic";
import { loadBeadIds, notedBeads, savedThread, tellConcierge } from "../chat";
import { button, focusKeyed, h } from "../dom";
import { isRemoteAgent, isUnconfirmed, plainSentence } from "../logic";
import { SOON } from "../renderSoon";
import { ownProjects } from "../role";
import { taskShipping } from "../shipStage";
import { finishedAsks, setAnswered, toAsk, askKey, type FinishedAsk } from "../shippedAskLogic";
import { HOST, stripMarkers, type ChatEvent } from "../thread";

export const SHIPPED_TITLE = "Shipped for you";
const WORKS = "Works, now that it's out.";

/** What the host is doing with an ask, from their first press to when they leave the Inbox. */
interface Row {
  ask: FinishedAsk;
  now: "asking" | "writing" | "worked" | "reopened";
  busy: boolean;
  problem: string;
  /** The note's field, kept across redraws so polling never takes a half-typed word. */
  box: HTMLTextAreaElement | null;
  /** The note already on the task, so trying again doesn't post it twice. */
  posted: string;
  /** Why the task was closed, which reopening clears; null until this row found it closed, so Undo
   *  never closes a task someone else had reopened. */
  reason: string | null;
  /** The answer has been on screen, so it may go when the Inbox is left. */
  seen: boolean;
}
const rows = new Map<string, Row>();

const listed = new WeakMap<readonly Bead[], { events: readonly ChatEvent[]; asks: FinishedAsk[] }>();

function asksIn(project: string): FinishedAsk[] {
  const beads = notedBeads(project);
  const events = savedThread(project);
  if (!beads.length || !events) return [];
  const had = listed.get(beads);
  if (had?.events === events) return had.asks;
  const mine = new Map(events.flatMap((e) => ((e.type === "sent" && !e.unwatched) || e.type === "steered") && (e.author ?? HOST).role === "host" ? [[e.id, e] as const] : []));
  const asks = finishedAsks(project, beads, (id) => mine.get(id) ?? null);
  listed.set(beads, { events, asks });
  return asks;
}

/** The asks to list: those in production with no answer, and those being answered or just answered. */
export function shippedAsks(now = Date.now()): { ask: FinishedAsk; where: string }[] {
  if (state.role === "guest") return [];
  const own = ownProjects().filter((p) => !isRemoteAgent(p));
  const here = new Set(own.map((p) => p.id));
  const kept = [...rows.values()].filter((r) => here.has(r.ask.project) && (r.now !== "asking" || r.busy || r.problem));
  const keys = new Set(kept.map((r) => askKey(r.ask)));
  const waiting = own.flatMap((p) => asksIn(p.id)).filter((a) => !keys.has(askKey(a)) && toAsk(a, now)).flatMap((ask) => {
    const { now: known, next } = taskShipping(call, ask.project, ask.reasons);
    void next?.then((s) => { if (s?.key === "in_production" && known?.key !== "in_production") render(SOON); });
    // Not read, not merged or not released yet: nothing to ask.
    return known?.key === "in_production" ? [{ ask, where: known.title }] : [];
  });
  return [...kept.map((r) => ({ ask: r.ask, where: "" })), ...waiting].sort((a, b) => b.ask.at - a.ask.at);
}

/** The Inbox was left: answers and failures that were shown go. One not shown yet stays, as does a
 *  half-written note. */
export function endShippedAnswers() {
  for (const [key, r] of rows) if (r.seen && !r.busy && !r.box?.value.trim()) rows.delete(key);
}

function rowOf(ask: FinishedAsk): Row {
  const key = askKey(ask);
  const r = rows.get(key) ?? { ask, now: "asking", busy: false, problem: "", box: null, posted: "", reason: null, seen: false };
  rows.set(key, r);
  return r;
}

const write = (ask: FinishedAsk, w: Record<string, string>) => call<string>("bead_write", { id: ask.project, bead: ask.last.id, write: w });
const taskNow = async (ask: FinishedAsk) => (await call<{ bead: Bead }>("bead_show", { id: ask.project, bead: ask.last.id })).bead;

/** Run one step at a time for `r`; `job` returns what to tell the host, or "". */
function run(r: Row, job: () => Promise<string>) {
  if (r.busy) return;
  Object.assign(r, { busy: true, problem: "", seen: false });
  render();
  void job().catch((e) => (isUnconfirmed(e) ? "Yoke can't tell whether that was saved. Look at the task before trying again." : `That wasn't saved. ${plainSentence(call, e)}`)).then((problem) => {
    Object.assign(r, { busy: false, problem });
    // The task list still shows the task as it was.
    void loadBeadIds(r.ask.project);
    render();
  });
}

const works = (r: Row) => run(r, async () => {
  await write(r.ask, { kind: "comment", text: WORKS });
  setAnswered(r.ask, true, Date.now());
  r.now = "worked";
  return "";
});

const undoWorks = (r: Row) => run(r, async () => {
  await write(r.ask, { kind: "comment", text: "Took back “Works”." });
  setAnswered(r.ask, false, Date.now());
  r.now = "asking";
  return "";
});

const notYet = (r: Row) => run(r, async () => {
  const note = r.box?.value.trim() ?? "";
  if (!note) return "Say what's still wrong, so an agent can fix it.";
  const text = `Not yet, now that it's out: ${note}`;
  const { ask } = r;
  // Read now: someone may have reopened it since the list was read, and may be working on it.
  const task = await taskNow(ask);
  // The note goes first, so no agent picks the task up without it.
  const by = r.posted === text ? null : await write(ask, { kind: "comment", text });
  r.posted = text;
  if (task.status === "closed") {
    r.reason = task.close_reason ?? "";
    try {
      await write(ask, { kind: "status", status: "open" });
    } catch (e) {
      return isUnconfirmed(e)
        ? "Your note is on the task, but Yoke can't tell whether the task was reopened. Look at the task before trying again."
        : `Your note is on the task, but the task wasn't reopened. ${plainSentence(call, e)}`;
    }
  }
  setAnswered(ask, true, Date.now());
  Object.assign(r, { now: "reopened", box: null });
  if (r.reason === null) return "Someone had already reopened the task. Your note is on it.";
  const others = ask.tasks.filter((id) => id !== ask.last.id);
  const ticket = `${commentTicket(task, by ?? "The host", text)}\n\n${task.id} is open again. It came from msg-${ask.message}${others.length ? `, as did ${others.join(", ")}: if the note is about one of those, reopen that one instead` : ""}.`;
  const p = state.projects.find((x) => x.id === ask.project);
  const told = !!p && (await tellConcierge(p, ticket).catch(() => false));
  return told ? "" : "The task is open again with your note, but the Concierge wasn't told.";
});

const undoNotYet = (r: Row) => run(r, async () => {
  const task = await taskNow(r.ask);
  if (task.status !== "open") {
    return task.status === "closed" ? "The task is already closed again." : "Work on the task has started again, so it wasn't closed. You can close it on the Board.";
  }
  await write(r.ask, r.reason?.trim() ? { kind: "close", reason: r.reason } : { kind: "status", status: "closed" });
  setAnswered(r.ask, false, Date.now());
  // The row goes; the task, closed again, asks afresh.
  rows.delete(askKey(r.ask));
  const p = state.projects.find((x) => x.id === r.ask.project);
  const undone = "Took back “Not yet”. The task is closed again.";
  await write(r.ask, { kind: "comment", text: undone }).catch(() => "");
  if (p) await tellConcierge(p, commentTicket(task, "The host", undone)).catch(() => false);
  return "";
});

function noteBox(r: Row): HTMLTextAreaElement {
  if (r.box) return r.box;
  const box = h("textarea", { class: "shipped-note", rows: "2", "aria-label": "What's still wrong?", placeholder: "What's still wrong?", "data-focus-key": `shipped-note:${askKey(r.ask)}`, "data-focus-fallback": `shipped-Undo:${askKey(r.ask)}` });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancel(r);
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.repeat) {
      e.preventDefault();
      notYet(r);
    }
  });
  return (r.box = box);
}

/** Back to the two answers. The words typed stay for the next press of Not yet. */
function cancel(r: Row) {
  if (r.busy) return;
  Object.assign(r, { now: "asking", problem: "" });
  render();
}

/** One ask's row. `lead` is what every Inbox row starts with; `open` shows the ask in its chat. */
export function shippedRow({ ask, where }: { ask: FinishedAsk; where: string }, lead: HTMLElement[], open: () => void): HTMLElement {
  const r = rows.get(askKey(ask));
  const at = r?.now ?? "asking";
  if (r && !r.busy) r.seen = true;
  // `next`: the button or field that takes the keyboard's place once this one goes.
  const act = (label: string, f: (r: Row) => void, next: string, cls = "shipped-answer") => {
    const b = button(label, () => f(rowOf(ask)), cls);
    // Not `disabled`: that would drop the keyboard's place while the change is saved.
    if (r?.busy) b.setAttribute("aria-disabled", "true");
    focusKeyed(b, `shipped-${label}:${askKey(ask)}`, `shipped-${next}:${askKey(ask)}`);
    return b;
  };
  const words = at === "worked" ? "Marked as working." : at === "reopened" ? (r?.reason === null ? "Your note is added." : "Reopened with your note.") : "Your ask is out. Did it work?";
  const quote = button(`“${firstLine(stripMarkers(ask.text), 120)}”`, open, "link shipped-ask");
  quote.title = where ? `${where}. Open your message in the chat` : "Open your message in the chat";
  const actions = at === "asking"
    ? [act("Works", works, "Undo"), act("Not yet", (row) => {
        if (row.busy) return;
        Object.assign(row, { now: "writing", problem: "" });
        render();
        noteBox(row).focus();
      }, "note")]
    : at === "writing" || (at === "reopened" && r?.reason === null) ? [] : [act("Undo", at === "worked" ? undoWorks : undoNotYet, "Works", "link")];
  const note = r && at === "writing" ? noteBox(r) : null;
  if (note && r) note.readOnly = r.busy;
  return h("li", { class: "inbox-request shipped-row", "data-shipped": ask.message },
    ...lead,
    h("span", { class: "inbox-request-text" }, h("span", { role: "status" }, words), " ", quote),
    h("span", { class: "inbox-request-actions" }, ...actions),
    note ? h("div", { class: "shipped-reopen" }, note, act("Reopen the task", notYet, "Undo", "btn primary"), act("Cancel", cancel, "Not yet")) : null,
    r?.problem ? h("p", { class: "room-note", role: "alert" }, r.problem) : null);
}

/** Start with no rows, for tests. */
export function forgetRows() {
  rows.clear();
}
