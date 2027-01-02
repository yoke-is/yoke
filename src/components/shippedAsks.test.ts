// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bead } from "../boardLogic";

const MSG = "01MADK2QG7A1B2C3D4E5F6G7H8";
const app = vi.hoisted(() => ({
  state: { role: "host", projects: [{ id: "p", name: "Garden", kitchen: { host: "local" } }] },
  call: vi.fn(),
  render: vi.fn(),
}));
vi.mock("../app", () => app);
const chat = vi.hoisted(() => ({ beads: [] as unknown[], events: [] as unknown[], tell: vi.fn(), load: vi.fn(async () => {}) }));
vi.mock("../chat", () => ({ notedBeads: () => chat.beads, savedThread: () => chat.events, tellConcierge: chat.tell, loadBeadIds: chat.load }));
vi.mock("../role", () => ({ ownProjects: () => app.state.projects }));

import { forgetShipping } from "../shipStage";
import { observeStop } from "../stopSignal";
import { forgetKept } from "../shippedAskLogic";
import { endShippedAnswers, forgetRows, shippedAsks, shippedRow } from "./shippedAsks";

const NOW = Date.parse("2026-12-20T12:00:00Z");
/** The task as the tracker has it, which the list the window holds can lag behind. */
let task: Bead;
let stage: { state: string | null; live: string | null };
let writes: Record<string, string>[];
let comments: { author: string; text: string; created_at: string }[];
let fail: (w: Record<string, string>) => unknown;

const sent = (over = {}) => ({ type: "sent", id: MSG, at: 1, text: "Make the button blue", to: "p", label: "AD", ...over });
const list = () => { chat.beads = [{ ...task }]; };

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  localStorage.clear();
  localStorage.setItem("yoke.inbox.shipped", JSON.stringify({ since: NOW - 3_600_000, answered: {} }));
  forgetKept();
  forgetRows();
  forgetShipping();
  observeStop(false);
  task = { id: "t-1", title: "Blue button", description: `msg-${MSG}`, status: "closed", issue_type: "task", priority: 2, assignee: "ada", labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: "2026-12-20T11:50:00Z", close_reason: "Merged in #12" };
  stage = { state: "merged", live: "release v1.2.0" };
  writes = [];
  comments = [];
  fail = () => null;
  chat.events = [sent()];
  chat.tell.mockReset().mockResolvedValue(true);
  app.call.mockReset().mockImplementation(async (cmd: string, a: { write: Record<string, string> }) => {
    if (cmd === "pull_request_stage") return stage;
    if (cmd === "bead_show") return { bead: { ...task }, comments: [...comments] };
    if (cmd !== "bead_write") return null;
    const no = fail(a.write);
    if (no) throw no;
    // As the backend does, whatever an earlier read said.
    const moved = (message: string) => { throw { kind: "changed", message }; };
    if (a.write.kind === "reopen" && task.status !== "closed") moved("Someone had already reopened the task.");
    if (a.write.kind === "close" && task.status === "in_progress") moved("Work on the task has started again, so it wasn't closed.");
    if (a.write.kind === "close" && task.status === "closed" && task.close_reason !== a.write.reason) moved("Someone had already closed it.");
    writes.push(a.write);
    if (a.write.kind === "comment") comments.push({ author: "Dan", text: a.write.text, created_at: "" });
    if (a.write.kind === "reopen") Object.assign(task, { status: "open", closed_at: null, close_reason: null });
    if (a.write.kind === "close") Object.assign(task, { status: "closed", closed_at: new Date().toISOString(), close_reason: a.write.reason });
    return "Dan";
  });
  list();
});

// Faking the clock again doesn't move back one a test has moved.
afterEach(() => void vi.useRealTimers());

const settle = () => new Promise((r) => setTimeout(r));
const row = () => {
  const [item] = shippedAsks(Date.now());
  if (!item) return null;
  const el = shippedRow(item, [], () => {});
  document.body.replaceChildren(el);
  return el;
};
const press = async (label: string) => {
  const b = [...row()!.querySelectorAll("button")].find((x) => x.textContent === label);
  if (!b) throw new Error(`no ${label}`);
  b.click();
  await settle();
};
const text = () => row()?.textContent ?? null;
const out = async () => { shippedAsks(); await settle(); await settle(); };
const writeNote = async (words: string) => {
  await press("Not yet");
  row()!.querySelector("textarea")!.value = words;
  await press("Reopen the task");
};

it("asks once the pull request is in a release, and not while it is only merged or can't be read", async () => {
  expect(row()).toBeNull();
  await out();
  expect(text()).toBe("Your ask is out. Did it work? “Make the button blue”WorksNot yet");
  expect(row()!.querySelector<HTMLElement>(".shipped-ask")!.title).toBe("#12 in release v1.2.0. Open your message in the chat");
  for (const other of [{ state: "merged", live: null }, { state: "open", live: null }, { state: "closed", live: null }, { state: null, live: null }]) {
    forgetShipping();
    stage = other;
    await out();
    expect(row(), JSON.stringify(other)).toBeNull();
  }
});

it("reads nothing from GitHub while everything is stopped", async () => {
  observeStop(true);
  await out();
  expect(app.call).not.toHaveBeenCalled();
  expect(row()).toBeNull();
});

it("asks only the person who asked", async () => {
  for (const who of [{ author: { name: "Ana", role: "guest", id: "u1" } }, { author: { name: "Yoke", role: "notice" } }, { unwatched: true }]) {
    chat.events = [sent(who)];
    await out();
    expect(row(), JSON.stringify(who)).toBeNull();
  }
  expect(app.call).not.toHaveBeenCalled();
});

it("Works is said on the task, and Undo takes it back and asks again", async () => {
  await out();
  await press("Works");
  expect(writes).toEqual([{ kind: "comment", text: "Works, now that it's out." }]);
  expect(chat.tell).not.toHaveBeenCalled();
  expect(text()).toBe("Marked as working. “Make the button blue”Undo");
  await press("Undo");
  expect(writes[1]).toEqual({ kind: "comment", text: "Took back “Works”." });
  expect(text()).toContain("Did it work?");
});

it("an answer goes when the Inbox is left, and stays gone after a restart", async () => {
  await out();
  await press("Works");
  row();
  endShippedAnswers();
  expect(row()).toBeNull();
  forgetRows();
  forgetKept();
  expect(row()).toBeNull();
});

it("an answer that lands while the Inbox is closed is still shown once", async () => {
  await out();
  await press("Works");
  endShippedAnswers();
  expect(text()).toContain("Marked as working.");
});

it("Not yet puts the note on the task before reopening it, then tells the Concierge", async () => {
  await out();
  await writeNote("It is still green");
  expect(writes).toEqual([{ kind: "comment", text: "Not yet, now that it's out: It is still green" }, { kind: "reopen" }]);
  expect(chat.tell).toHaveBeenCalledTimes(1);
  expect(chat.tell.mock.calls[0][1]).toContain("Dan commented on t-1 “Blue button”:\n\nNot yet, now that it's out: It is still green");
  expect(chat.tell.mock.calls[0][1]).toContain(`t-1 is open again. It came from msg-${MSG}.`);
  expect(text()).toBe("Reopened with your note. “Make the button blue”Undo");
});

it("Undo closes the task again with the reason reopening cleared, and asks afresh", async () => {
  await out();
  await writeNote("It is still green");
  expect(task.close_reason).toBeNull();
  await press("Undo");
  expect(writes[2]).toEqual({ kind: "close", reason: "Merged in #12" });
  expect(task).toMatchObject({ status: "closed", close_reason: "Merged in #12" });
  expect(chat.tell).toHaveBeenCalledTimes(2);
  expect(chat.tell.mock.calls[1][1]).toContain("Dan commented on t-1 “Blue button”:\n\nTook back “Not yet”.");
  list();
  await out();
  expect(text()).toContain("Did it work?");
});

it("says when the Concierge wasn't told of an Undo, and asks afresh once the Inbox is left", async () => {
  await out();
  await writeNote("It is still green");
  chat.tell.mockResolvedValue(false);
  await press("Undo");
  list();
  await out();
  expect(shippedAsks()).toHaveLength(1);
  expect(text()).toContain("The task is closed again.");
  expect(text()).toContain("The Concierge wasn't told, so an agent may still start on it.");
  endShippedAnswers();
  expect(text()).toContain("Did it work?");
});

it("Undo leaves a task alone once work on it has started again", async () => {
  await out();
  await writeNote("It is still green");
  task.status = "in_progress";
  await press("Undo");
  expect(task.status).toBe("in_progress");
  expect(writes).toHaveLength(2);
  expect(text()).toContain("Work on the task has started again, so it wasn't closed.");
});

it("adds the note without touching a task someone already reopened, and offers no Undo of theirs", async () => {
  await out();
  task.status = "in_progress";
  await writeNote("It is still green");
  expect(writes.map((w) => w.kind)).toEqual(["comment"]);
  expect(text()).toBe("Your note is added. “Make the button blue”Someone had already reopened the task. Your note is on it.");
});

it("an empty note sends nothing", async () => {
  await out();
  await writeNote("  ");
  expect(writes).toEqual([]);
  expect(text()).toContain("Say what's still wrong, so an agent can fix it.");
});

const refused = { kind: "failed", message: "the tracker is locked" };
const unsure = { kind: "unconfirmed", message: "no answer" };
const slow = { kind: "timeout", message: "bd took too long" };
const dropped = { kind: "unreachable", message: "the connection closed" };

it.each([["refused", refused, "That wasn't saved."], ["unconfirmed", unsure, "Yoke can't tell whether that was saved."], ["timed out", slow, "Yoke can't tell whether that was saved."], ["cut off", dropped, "Yoke can't tell whether that was saved."]])("Works %s: says so and keeps asking", async (_n, e, words) => {
  await out();
  fail = () => e;
  await press("Works");
  expect(text()).toContain("Did it work?");
  expect(text()).toContain(words);
  fail = () => null;
  await press("Works");
  expect(text()).toContain("Marked as working.");
});

it("a note that isn't saved reopens nothing and keeps the words", async () => {
  await out();
  fail = (w) => (w.kind === "comment" ? refused : null);
  await writeNote("It is still green");
  expect(task.status).toBe("closed");
  expect(row()!.querySelector("textarea")!.value).toBe("It is still green");
  expect(text()).toContain("That wasn't saved.");
});

it.each([["refused", refused, "the task wasn't reopened"], ["unconfirmed", unsure, "Yoke can't tell whether the task was reopened"], ["timed out", slow, "Yoke can't tell whether the task was reopened"], ["cut off", dropped, "Yoke can't tell whether the task was reopened"]])("a reopen %s after the note was saved says which half is done, and trying again posts no second note", async (_n, e, words) => {
  await out();
  fail = (w) => (w.kind === "reopen" ? e : null);
  await writeNote("It is still green");
  expect(text()).toContain(words);
  fail = () => null;
  await press("Reopen the task");
  expect(writes.map((w) => w.kind)).toEqual(["comment", "reopen"]);
  expect(text()).toContain("Reopened with your note.");
});

it("a reopen that went through though its answer was lost can still be undone with its reason", async () => {
  await out();
  fail = (w) => {
    if (w.kind !== "reopen") return null;
    Object.assign(task, { status: "open", close_reason: null });
    return unsure;
  };
  await writeNote("It is still green");
  fail = () => null;
  await press("Reopen the task");
  expect(writes.map((w) => w.kind)).toEqual(["comment"]);
  await press("Undo");
  expect(writes[1]).toEqual({ kind: "close", reason: "Merged in #12" });
});

it.each(["Works", "Not yet"])("%s saved though bd was too slow to say so isn't posted twice", async (answer) => {
  await out();
  fail = (w) => { if (w.kind !== "comment") return null; writes.push(w); comments.push({ author: "Dan", text: w.text, created_at: "" }); return slow; };
  if (answer === "Works") await press("Works");
  else await writeNote("It is still green");
  fail = () => null;
  await press(answer === "Works" ? "Works" : "Reopen the task");
  expect(writes.filter((w) => w.kind === "comment")).toHaveLength(1);
  expect(text()).toContain(answer === "Works" ? "Marked as working." : "Reopened with your note.");
  if (answer === "Not yet") expect(chat.tell.mock.calls[0][1]).toContain("Dan commented on t-1 “Blue button”:");
});

it("an Undo that was refused says so, and leaves a later close by someone else theirs", async () => {
  await out();
  await writeNote("It is still green");
  fail = (w) => (w.kind === "close" ? refused : null);
  await press("Undo");
  expect(text()).toContain("That wasn't saved.");
  fail = () => null;
  Object.assign(task, { status: "closed", close_reason: "Not needed" });
  await press("Undo");
  expect(chat.tell).toHaveBeenCalledTimes(1);
  expect(text()).toContain("Someone had already closed it.");
});

it("an Undo that closed the task though Yoke couldn't tell is finished by trying again", async () => {
  await out();
  await writeNote("It is still green");
  fail = (w) => {
    if (w.kind !== "close") return null;
    Object.assign(task, { status: "closed", closed_at: new Date().toISOString(), close_reason: w.reason });
    return slow;
  };
  await press("Undo");
  expect(text()).toContain("Yoke can't tell whether that was saved.");
  expect(chat.tell).toHaveBeenCalledTimes(1);
  fail = () => null;
  await press("Undo");
  expect(comments.at(-1)!.text).toContain("Took back “Not yet”.");
  expect(chat.tell).toHaveBeenCalledTimes(2);
  expect(text()).toBe("The task is closed again. “Make the button blue”");
});

it("Undo says when someone else had closed the task, and tells no one", async () => {
  await out();
  await writeNote("It is still green");
  Object.assign(task, { status: "closed", close_reason: "Not needed" });
  await press("Undo");
  expect(writes).toHaveLength(2);
  expect(chat.tell).toHaveBeenCalledTimes(1);
  expect(text()).toBe("The task is closed again. “Make the button blue”Someone had already closed it.");
});

it("a task that can't be read changes nothing and says so", async () => {
  await out();
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: unknown) => { if (cmd === "bead_show") throw slow; return real(cmd, a); });
  await writeNote("It is still green");
  expect(writes).toEqual([]);
  expect(text()).toContain("Couldn't read the task.");
});

it("a draw while the window is hidden isn't a look, so it is read once it is back", async () => {
  stage = { state: "merged", live: null };
  await out();
  stage = { state: "merged", live: "release v1.2.0" };
  Object.defineProperty(document, "hidden", { value: true, configurable: true });
  vi.setSystemTime(NOW + 61 * 60_000);
  await out();
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  await out();
  expect(text()).toContain("Did it work?");
});

it("Undo never closes a task someone else reopened after this reopen was refused", async () => {
  await out();
  fail = (w) => (w.kind === "reopen" ? refused : null);
  await writeNote("It is still green");
  fail = () => null;
  Object.assign(task, { status: "open", close_reason: null });
  await press("Reopen the task");
  expect(writes.map((w) => w.kind)).toEqual(["comment"]);
  expect(text()).toContain("Someone had already reopened the task.");
  expect([...row()!.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Undo");
});

it("a half-written note doesn't keep an ask marked as working in the Inbox", async () => {
  await out();
  await press("Not yet");
  row()!.querySelector("textarea")!.value = "half";
  await press("Cancel");
  await press("Works");
  row();
  endShippedAnswers();
  expect(row()).toBeNull();
});

it("looks at an unreleased ask once an hour, and asks once it is out", async () => {
  stage = { state: "merged", live: null };
  await out();
  for (let min = 1; min < 60; min += 5) { vi.setSystemTime(NOW + min * 60_000); await out(); }
  const reads = () => app.call.mock.calls.filter(([c]) => c === "pull_request_stage").length;
  expect(reads()).toBe(1);
  // Looked at again and still only merged: nothing is asked, in that draw or the next.
  vi.setSystemTime(NOW + 61 * 60_000);
  expect(row()).toBeNull();
  await settle();
  expect(row()).toBeNull();
  expect(reads()).toBe(2);
  stage = { state: "merged", live: "release v1.2.0" };
  vi.setSystemTime(NOW + 122 * 60_000);
  await out();
  expect(reads()).toBe(3);
  expect(text()).toContain("Did it work?");
});

it("says when the Concierge wasn't told", async () => {
  await out();
  chat.tell.mockResolvedValue(false);
  await writeNote("It is still green");
  expect(text()).toContain("The task is open again with your note, but the Concierge wasn't told.");
});

it.each(["Works", "Not yet"])("while %s is being saved, a second press or Cancel does nothing", async (answer) => {
  await out();
  let go!: () => void;
  const held = new Promise<void>((r) => (go = r));
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: unknown) => { if (cmd === "bead_write") await held; return real(cmd, a); });
  if (answer === "Works") await press("Works");
  else await writeNote("It is still green");
  for (const label of answer === "Works" ? ["Works", "Not yet"] : ["Reopen the task", "Cancel"]) await press(label);
  expect(row()!.querySelectorAll("[aria-disabled=true]")).toHaveLength(2);
  // Leaving meanwhile doesn't lose it.
  endShippedAnswers();
  go();
  await settle();
  await settle();
  expect(writes.filter((w) => w.kind === "comment")).toHaveLength(1);
  expect(text()).toContain(answer === "Works" ? "Marked as working." : "Reopened with your note.");
});

it("Cancel and leaving the Inbox keep a half-written note", async () => {
  await out();
  await press("Not yet");
  const box = row()!.querySelector("textarea")!;
  box.value = "It is sti";
  expect(row()!.querySelector("textarea")).toBe(box);
  await press("Cancel");
  expect(text()).toContain("Did it work?");
  endShippedAnswers();
  await press("Not yet");
  expect(row()!.querySelector("textarea")!.value).toBe("It is sti");
});

it("the note's Escape and ⌘Return are an input method's while it has a word open", async () => {
  await out();
  await press("Not yet");
  const box = row()!.querySelector("textarea")!;
  box.value = "まだ";
  const key = (init: KeyboardEventInit) => box.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  // WebKit sends the key after the word is in, told only by its code.
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    key({ key: "Escape", ...ime });
    key({ key: "Enter", metaKey: true, ...ime });
    await settle();
    expect(row()!.querySelector("textarea"), JSON.stringify(ime)).toBe(box);
    expect(writes).toEqual([]);
  }
  key({ key: "Escape" });
  expect(row()!.querySelector("textarea")).toBeNull();
});

it("a stale read never reopens a task someone else had reopened", async () => {
  await out();
  const real = app.call.getMockImplementation()!;
  const old = { ...task };
  Object.assign(task, { status: "in_progress", close_reason: null });
  app.call.mockImplementation(async (cmd: string, a: unknown) => (cmd === "bead_show" ? { bead: old, comments: [] } : real(cmd, a)));
  await writeNote("It is still green");
  expect(task.status).toBe("in_progress");
  expect(text()).toContain("Someone had already reopened the task. Your note is on it.");
  expect([...row()!.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Undo");
});

it("Undo goes by the task, not by a read that still has it closed", async () => {
  await out();
  const old = { ...task };
  await writeNote("It is still green");
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: unknown) => (cmd === "bead_show" ? { bead: old, comments: [] } : real(cmd, a)));
  await press("Undo");
  expect(task).toMatchObject({ status: "closed", close_reason: "Merged in #12" });
  expect(text()).toBe("The task is closed again. “Make the button blue”");
});

it("says when Undo's comment wasn't saved", async () => {
  await out();
  await writeNote("It is still green");
  fail = (w) => (w.kind === "comment" ? refused : null);
  await press("Undo");
  expect(text()).toContain("The task is closed again. “Make the button blue”The task's comments may not say so.");
});

it("finds a comment it had saved though someone else commented since", async () => {
  await out();
  fail = (w) => { comments.push({ author: "Dan", text: w.text, created_at: "" }, { author: "Ana", text: "Nice", created_at: "" }); return slow; };
  await press("Works");
  fail = () => null;
  await press("Works");
  expect(comments.filter((c) => c.author === "Dan")).toHaveLength(1);
  expect(text()).toContain("Marked as working.");
});

it("a failure beside a half-written note doesn't hold the row once the Inbox is left", async () => {
  await out();
  await press("Not yet");
  row()!.querySelector("textarea")!.value = "half";
  await press("Cancel");
  fail = () => refused;
  await press("Works");
  expect(text()).toContain("That wasn't saved.");
  endShippedAnswers();
  Object.assign(task, { status: "in_progress" });
  list();
  expect(row()).toBeNull();
});

it("one message sent to two agents is asked about once, when both are done", async () => {
  const OTHER = MSG.slice(0, -1) + "9";
  chat.events = [sent({ group_id: "g" }), sent({ id: OTHER, group_id: "g" })];
  const second = { ...task, id: "t-2", description: `msg-${OTHER}` };
  chat.beads = [{ ...task }, { ...second, status: "open", closed_at: null, close_reason: null }];
  await out();
  expect(row()).toBeNull();
  chat.beads = [{ ...task }, second];
  await out();
  expect(shippedAsks()).toHaveLength(1);
});

it("an ask drawn while the window is hidden hasn't been shown", async () => {
  await out();
  Object.defineProperty(document, "hidden", { value: true, configurable: true });
  row();
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  vi.setSystemTime(NOW + 8 * 24 * 60 * 60_000);
  await out();
  expect(text()).toContain("Did it work?");
});

it("a failed read is tried again soon, then less often", async () => {
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: unknown) => { if (cmd === "pull_request_stage") throw refused; return real(cmd, a); });
  const reads = () => app.call.mock.calls.filter(([c]) => c === "pull_request_stage").length;
  await out();
  expect(reads()).toBe(1);
  for (let min = 1; min <= 240; min++) { vi.setSystemTime(NOW + min * 60_000); await out(); }
  expect(reads()).toBeGreaterThan(3);
  expect(reads()).toBeLessThan(12);
});

it("an ask whose first read failed is asked about once a later one works", async () => {
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: unknown) => { if (cmd === "pull_request_stage") throw refused; return real(cmd, a); });
  await out();
  app.call.mockImplementation(real);
  vi.setSystemTime(NOW + 2 * 60_000);
  await out();
  expect(text()).toContain("Did it work?");
});

it("a read cut off by Stop is made again right after Resume", async () => {
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: unknown) => { if (cmd === "pull_request_stage") { observeStop(true); throw { kind: "stopped", message: "" }; } return real(cmd, a); });
  await out();
  app.call.mockImplementation(real);
  observeStop(false);
  await out();
  expect(text()).toContain("Did it work?");
});
