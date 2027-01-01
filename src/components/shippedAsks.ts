/** The Inbox's "Your ask is out. Did it work?": one line for each of the host's asks once every pull
 *  request of its tasks is in production. Works says so on the task; Not yet reopens the task with
 *  the host's note. Both are comments and changes on the task, and both have an Undo. */
import { call, render, state } from "../app";
import { firstLine } from "../attention";
import { commentTicket, type Bead, type BeadDetail } from "../boardLogic";
import { loadBeadIds, notedBeads, savedThread, tellConcierge } from "../chat";
import { button, focusKeyed, h } from "../dom";
import { hostOnlyMark } from "../imessageLogic";
import { isRemoteAgent, isUnconfirmed, isUnreachable, plainSentence, toUiError } from "../logic";
import { SOON } from "../renderSoon";
import { ownProjects } from "../role";
import { taskShipping } from "../shipStage";
import { connectionsRunning } from "../stopSignal";
import type { Shipping } from "../shipStageLogic";
import { finishedAsks, noteShown, setAnswered, toAsk, askKey, type FinishedAsk } from "../shippedAskLogic";
import { HOST, stripMarkers, type ChatEvent } from "../thread";

export const SHIPPED_TITLE = "Shipped for you";
const WORKS = "Works, now that it's out.";

/** What the host is doing with an ask, from their first press to when they leave the Inbox. */
interface Row {
  ask: FinishedAsk;
  now: "asking" | "writing" | "worked" | "reopened" | "closed";
  busy: boolean;
  problem: string;
  /** The note's field, kept across redraws so polling never takes a half-typed word. */
  box: HTMLTextAreaElement | null;
  /** The note already on the task, so trying again doesn't post it twice. */
  posted: string;
  /** Who the comments are from, as the tracker names the person. */
  by: string;
  /** The comment that may or may not have been saved: looked for before it is written again. */
  unsure: string;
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
  const mine = new Map(events.flatMap((e) => ((e.type === "sent" && !e.unwatched) || e.type === "steered") && (e.author ?? HOST).role === "host" ? [[e.id, { text: e.text, at: e.at, group: e.type === "sent" ? e.group_id : undefined }] as const] : []));
  const asks = finishedAsks(project, beads, (id) => mine.get(id) ?? null);
  listed.set(beads, { events, asks });
  return asks;
}

/** An ask still waiting for its release is looked at again this often: a project that never releases
 *  mustn't keep Yoke asking GitHub about each thing it finished. */
const LOOK_MS = 60 * 60_000;
const looks = new Map<string, { at: number; found: Shipping | null; wait: number }>();
/** After a read that failed: soon at first, then less often, since one pull request that can never
 *  be read would otherwise have the rest of its ask read again every few minutes. */
const FAILED_MS = 60_000;

/** Where `ask` is in production, or null while it isn't or that isn't known. */
function releasedIn(ask: FinishedAsk, now: number): string | null {
  const key = askKey(ask);
  const last = looks.get(key);
  if (last && last.found?.key !== "in_production" && now - last.at < last.wait) return null;
  const { now: known, next } = taskShipping(call, ask.project, ask.reasons);
  // Nothing is read while everything is stopped or the window is hidden, so that is no look.
  if (!next && known && connectionsRunning() && !document.hidden) looks.set(key, { at: now, found: known, wait: LOOK_MS });
  void next?.then((found) => {
    // One cut off by Stop is no look either.
    if (connectionsRunning()) looks.set(key, { at: Date.now(), found, wait: found ? LOOK_MS : last && !last.found ? Math.min(2 * last.wait, LOOK_MS) : FAILED_MS });
    if (found?.key === "in_production" && known?.key !== "in_production") render(SOON);
  });
  return known?.key === "in_production" ? known.title : null;
}

/** The asks to list: those in production with no answer, and those being answered or just answered. */
export function shippedAsks(now = Date.now()): { ask: FinishedAsk; where: string }[] {
  if (state.role === "guest") return [];
  const own = ownProjects().filter((p) => !isRemoteAgent(p));
  const here = new Set(own.map((p) => p.id));
  // Closed again by Undo: its row goes once the list has the task closed, which asks afresh.
  for (const [key, r] of rows) if (r.now === "closed" && !r.busy && !r.problem && asksIn(r.ask.project).some((a) => a.message === r.ask.message && askKey(a) !== key)) rows.delete(key);
  const kept = [...rows.values()].filter((r) => here.has(r.ask.project) && (r.now !== "asking" || r.busy || r.problem));
  const showing = new Set(kept.map((r) => r.ask.message));
  const waiting = own.flatMap((p) => asksIn(p.id)).filter((a) => !showing.has(a.message) && toAsk(a, now)).flatMap((ask) => {
    const where = releasedIn(ask, now);
    return where === null ? [] : [{ ask, where }];
  });
  return [...kept.map((r) => ({ ask: r.ask, where: "" })), ...waiting].sort((a, b) => b.ask.at - a.ask.at);
}

/** The Inbox was left: answers and failures that were shown go. One not shown yet stays, as does a
 *  half-written note. */
export function endShippedAnswers() {
  for (const [key, r] of rows) {
    if (!r.seen || r.busy) continue;
    if (!r.box?.value.trim()) rows.delete(key);
    // Only the words are kept: the failure was read, and would hold the row here.
    else if (r.now === "asking") r.problem = "";
  }
}

function rowOf(ask: FinishedAsk): Row {
  const key = askKey(ask);
  const r = rows.get(key) ?? { ask, now: "asking", busy: false, problem: "", box: null, posted: "", by: "", unsure: "", reason: null, seen: false };
  rows.set(key, r);
  return r;
}

/** A write that failed. `maybe`: it may have been made all the same, since bd can finish one it was
 *  too slow to answer, and a connection to another Mac can drop after it. */
class Unwritten extends Error {
  constructor(readonly why: unknown) {
    super("not written");
  }
  get maybe() {
    return isUnconfirmed(this.why) || isUnreachable(toUiError(this.why));
  }
  /** Someone else had moved the task on, so it was left as it is; the message says how. */
  get changed() {
    return toUiError(this.why).kind === "changed";
  }
}
const write = (ask: FinishedAsk, w: Record<string, string>) => call<string>("bead_write", { id: ask.project, bead: ask.last.id, write: w }).catch((e) => { throw new Unwritten(e); });
const detail = (ask: FinishedAsk) => call<BeadDetail>("bead_show", { id: ask.project, bead: ask.last.id });
const taskNow = async (ask: FinishedAsk): Promise<Bead> => (await detail(ask)).bead;

/** What this row writes on a task, newest last: another person's comment may have come after it. */
const OURS = /^(Works, now that it's out\.$|Not yet, now that it's out: |Took back “)/;

/** Say `text` on the task, unless it is what an earlier try of this row turns out to have saved. */
async function comment(r: Row, text: string) {
  const last = r.unsure === text ? (await detail(r.ask)).comments.filter((c) => OURS.test(c.text.trim())).at(-1) : undefined;
  try {
    r.by = last?.text.trim() === text ? last.author : await write(r.ask, { kind: "comment", text });
    r.unsure = "";
  } catch (e) {
    if (e instanceof Unwritten && e.maybe) r.unsure = text;
    throw e;
  }
}

/** Run one step at a time for `r`; `job` returns what to tell the host, or "". */
function run(r: Row, job: () => Promise<string>) {
  if (r.busy) return;
  Object.assign(r, { busy: true, problem: "", seen: false });
  render();
  void job().catch((e) => (e instanceof Unwritten ? (e.maybe ? "Yoke can't tell whether that was saved. Try again: it looks at the task first." : `That wasn't saved. ${plainSentence(call, e.why)}`) : `Couldn't read the task. ${plainSentence(call, e)}`)).then((problem) => {
    Object.assign(r, { busy: false, problem });
    // The task list still shows the task as it was.
    void loadBeadIds(r.ask.project);
    render();
  });
}

const works = (r: Row) => run(r, async () => {
  await comment(r, WORKS);
  setAnswered(r.ask, true, Date.now());
  Object.assign(r, { now: "worked", box: null });
  return "";
});

const undoWorks = (r: Row) => run(r, async () => {
  await comment(r, "Took back “Works”.");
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
  if (r.posted !== text) await comment(r, text);
  r.posted = text;
  if (task.status === "closed") {
    // Set by an earlier try that may have reopened it, which is then why it is open.
    const tried = r.reason;
    r.reason = task.close_reason ?? "";
    try {
      await write(ask, { kind: "reopen" });
    } catch (e) {
      if (!(e instanceof Unwritten)) throw e;
      if (e.maybe) return "Your note is on the task, but Yoke can't tell whether the task was reopened. Try again: it looks at the task first.";
      // It wasn't reopened, so whoever reopens it from here isn't this row.
      r.reason = e.changed ? tried : null;
      if (!e.changed) return `Your note is on the task, but the task wasn't reopened. ${plainSentence(call, e.why)}`;
    }
  }
  setAnswered(ask, true, Date.now());
  Object.assign(r, { now: "reopened", box: null });
  if (r.reason === null) return "Someone had already reopened the task. Your note is on it.";
  const others = ask.tasks.filter((id) => id !== ask.last.id);
  const ticket = `${commentTicket(task, r.by, text)}\n\n${task.id} is open again. It came from msg-${ask.message}${others.length ? `, as did ${others.join(", ")}: if the note is about one of those, reopen that one instead` : ""}.`;
  const p = state.projects.find((x) => x.id === ask.project);
  const told = !!p && (await tellConcierge(p, ticket).catch(() => false));
  return told ? "" : "The task is open again with your note, but the Concierge wasn't told.";
});

const undoNotYet = (r: Row) => run(r, async () => {
  try {
    // "Closed" is the reason bd gives a task closed without one.
    await write(r.ask, { kind: "close", reason: r.reason?.trim() || "Closed" });
  } catch (e) {
    if (!(e instanceof Unwritten) || !e.changed) throw e;
    if ((await taskNow(r.ask).catch(() => null))?.status === "closed") r.now = "closed";
    return toUiError(e.why).message;
  }
  setAnswered(r.ask, false, Date.now());
  r.now = "closed";
  const undone = "Took back “Not yet”. The task is closed again.";
  const said = await write(r.ask, { kind: "comment", text: undone }).then(() => true, () => false);
  const p = state.projects.find((x) => x.id === r.ask.project);
  const told = !!p && (await tellConcierge(p, commentTicket(r.ask.last, r.by, undone)).catch(() => false));
  return [said ? "" : "The task's comments may not say so.", told ? "" : "The Concierge wasn't told, so an agent may still start on it."].filter(Boolean).join(" ");
});

/** A control's place for the keyboard. By message, since closing a task again makes it a new ask. */
const focusOf = (ask: FinishedAsk, control: string) => `shipped-${control}:${ask.project}:${ask.message}`;

function noteBox(r: Row): HTMLTextAreaElement {
  if (r.box) return r.box;
  const box = h("textarea", { class: "shipped-note", rows: "2", "aria-label": "What's still wrong?", placeholder: "What's still wrong?", "data-focus-key": focusOf(r.ask, "note"), "data-focus-fallback": `${focusOf(r.ask, "Undo")}\n${focusOf(r.ask, "quote")}` });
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
  if (!document.hidden) noteShown(ask, Date.now());
  // `next`: the button or field that takes the keyboard's place once this one goes.
  const act = (label: string, f: (r: Row) => void, next: string, cls = "shipped-answer") => {
    const b = button(label, () => f(rowOf(ask)), cls);
    // Not `disabled`: that would drop the keyboard's place while the change is saved.
    if (r?.busy) b.setAttribute("aria-disabled", "true");
    focusKeyed(b, focusOf(ask, label), focusOf(ask, next), focusOf(ask, "quote"));
    return b;
  };
  const words = at === "closed" ? "The task is closed again." : at === "worked" ? "Marked as working." : at === "reopened" ? (r?.reason === null ? "Your note is added." : "Reopened with your note.") : "Your ask is out. Did it work?";
  const quote = button(`“${firstLine(stripMarkers(ask.text), 120)}”`, open, "link shipped-ask");
  for (const mark in hostOnlyMark(savedThread(ask.project), ask.message)) quote.setAttribute(mark, "");
  focusKeyed(quote, focusOf(ask, "quote"));
  quote.title = where ? `${where}. Open your message in the chat` : "Open your message in the chat";
  const actions = at === "asking"
    ? [act("Works", works, "Undo"), act("Not yet", (row) => {
        if (row.busy) return;
        Object.assign(row, { now: "writing", problem: "" });
        render();
        noteBox(row).focus();
      }, "note")]
    : at === "writing" || at === "closed" || (at === "reopened" && r?.reason === null) ? [] : [act("Undo", at === "worked" ? undoWorks : undoNotYet, "Works", "link")];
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
  looks.clear();
}
