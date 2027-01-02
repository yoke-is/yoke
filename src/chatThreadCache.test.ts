// @vitest-environment happy-dom
// The window keeps what the passes over a whole thread worked out (src/thread.ts `kept`), and loads
// the thread once at launch. Each change a poll brings must show in those answers at once.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(),
  state: { projects: [{ id: "p" }], loaded: true, setup: false, role: "host", mode: { kind: "view" }, view: "chat", notice: "" },
}));
vi.mock("./app", () => app);
vi.mock("./components/composer", () => ({ hasComposerDrafts: () => false }));
vi.mock("./components/memoryView", () => ({ memoryBlocksRestart: () => false }));
vi.mock("./voice/composer", () => ({ voiceBlocksRestart: () => false }));
vi.mock("./components/attachments", () => ({ messageFor: () => ({ sent: [] }) }));

beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); app.call.mockReset(); app.render.mockClear(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

const MARK = "<!-- yoke:needs-answer -->";
const asked = { type: "posted" as const, id: "o1", at: 1, file: "o1.md", text: `${MARK}\nProd or staging?` };

/** The chat module after launch, with a backend whose polls hand out `next` one batch at a time. */
async function launched() {
  const chat = await import("./chat");
  const thread = await import("./thread");
  const reactions = await import("./reactionLogic");
  const batches: unknown[][] = [];
  const polls: { cmd: string; since: unknown }[] = [];
  let cursor = 1;
  app.call.mockImplementation(async (cmd: string, a: { cursor?: boolean; since?: number }) => {
    if (cmd === "chat_history") return a.cursor ? { events: [asked], errors: [], cursor, full: true } : [asked];
    if (cmd === "chat_poll" || cmd === "chat_outbox") {
      polls.push({ cmd, since: a.since });
      const events = batches.shift() ?? [];
      cursor += events.length;
      return { events, errors: [], agent_requests: [], cursor, full: false };
    }
    return null;
  });
  await chat.loadThreads([{ id: "p" } as never]);
  chat.startPolling();
  const events = () => chat.chat.threads.get("p")!;
  // What the chat asks of the thread on each redraw, kept per thread, and asked twice so the
  // second answer comes from what was kept.
  const answers = (list = events()) => {
    const read = () => ({
      waiting: thread.waitingAsks(list, thread.HOST, new Set()).map((e) => ("text" in e ? e.text : e.id)),
      turns: thread.turns(list).map((t) => [t.id, t.replies.map((r) => r.text)]),
      places: thread.drawnPlaces(list).map((d) => d.key),
      reactions: reactions.reactionsOn(list, "posted|o1", thread.HOST).map((r) => [r.emoji, r.names]),
    });
    read();
    return read();
  };
  /** Hand out one batch and let the next poll take it (the outbox's, every 15 s, with no message open). */
  const arrive = async (...e: unknown[]) => {
    batches.push(e);
    await vi.advanceTimersByTimeAsync(15000);
  };
  return { chat, events, answers, arrive, polls };
}

it("reads the thread once at launch: the first poll goes on from where the history stopped", async () => {
  const { polls } = await launched();
  await vi.advanceTimersByTimeAsync(31000);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "chat_history")).toEqual([["chat_history", { id: "p", cursor: true }]]);
  expect(polls.length).toBeGreaterThan(1);
  // No poll asks for the whole thread: each names the cursor the history (or the poll before) gave.
  expect(polls.filter((p) => typeof p.since !== "number")).toEqual([]);
  expect(polls[0]!.since).toBe(1);
});

it("a thread asked for again while it is being read is read once, and one that couldn't be read is read again", async () => {
  const chat = await import("./chat");
  const p = [{ id: "p" } as never], reads = (of = "chat_history") => app.call.mock.calls.filter(([cmd]) => cmd === of).length;
  let refusal = "preparing", broken = true;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "chat_outbox") throw { kind: refusal, message: "Refused." };
    if (cmd !== "chat_history") return null;
    if (broken) throw { kind: "io", message: "Unreadable." };
    return { events: [asked], errors: [], cursor: 1, full: true };
  });
  await Promise.all([chat.loadThreads(p, true), chat.loadThreads(p)]);
  expect([reads(), reads("get_settings"), chat.chat.sendError.get("p")]).toEqual([1, 1, "couldn't load this thread: Unreadable."]);
  chat.startPolling();
  broken = false;
  // Its Mac's check still runs, and reads it when it ends.
  await vi.advanceTimersByTimeAsync(15_000);
  expect(reads()).toBe(1);
  refusal = "swarm_unresolved";
  await vi.advanceTimersByTimeAsync(30_000);
  expect([reads(), chat.savedThread("p"), chat.chat.sendError.get("p")]).toEqual([2, [asked], undefined]);
  app.render.mockClear();
  await vi.advanceTimersByTimeAsync(15_000);
  expect([reads(), app.render.mock.calls.length]).toEqual([2, 0]);
});

it("a backend without the cursor still loads, and its first poll reads the whole thread", async () => {
  const chat = await import("./chat");
  const since: unknown[] = [];
  app.call.mockImplementation(async (cmd: string, a: { since?: number }) => {
    if (cmd === "chat_history") return [asked];
    if (cmd === "chat_poll" || cmd === "chat_outbox") since.push(a.since);
    return { events: [asked], errors: [], agent_requests: [], cursor: 1, full: true };
  });
  await chat.loadThreads([{ id: "p" } as never]);
  chat.startPolling();
  await vi.advanceTimersByTimeAsync(15000);
  expect(chat.chat.threads.get("p")!.map((e) => e.id)).toEqual(["o1"]);
  expect(since[0]).toBeUndefined();
});

it("a new message shows in what was kept at once", async () => {
  const { answers, arrive, events } = await launched();
  expect(answers().waiting).toEqual([`${MARK}\nProd or staging?`]);
  await arrive({ type: "sent", id: "m1", at: 2, text: "Staging.", to: "p", label: "AD" });
  expect(answers().waiting).toEqual([]);
  expect(answers().turns.map(([id]) => id)).toEqual(["o1", "m1"]);
  expect(answers()).toEqual(answers([...events()]));
});

it("the inbox's copy is the thread the chat shows, after a new message too, until a line is only shown here", async () => {
  const { chat, events, arrive } = await launched();
  expect(chat.savedThread("p")).toBe(events());
  await arrive({ type: "sent", id: "m1", at: 2, text: "Staging.", to: "p", label: "AD" });
  expect(events().map((e) => e.id)).toEqual(["o1", "m1"]);
  expect(chat.savedThread("p")).toBe(events());
  chat.chat.threads.set("p", [...events(), { type: "bot", id: "b1", at: 3, alias: "x", role: "bot", from: "x", text: "Shown, never saved" }]);
  await arrive({ type: "sent", id: "m2", at: 4, text: "And prod.", to: "p", label: "AD" });
  expect(events().map((e) => e.id)).toEqual(["o1", "m1", "m2", "b1"]);
  expect(chat.savedThread("p")!.map((e) => e.id)).toEqual(["o1", "m1", "m2"]);
});

it("a reviewer's edit shows in what was kept at once", async () => {
  const { answers, arrive, events } = await launched();
  // A post shown before review that asks nothing, then the reviewer's edit that makes it ask.
  await arrive({ type: "posted", id: "t2", at: 2, file: "t2.md", text: "_Shown before review._\n\nDeploying now." });
  expect(answers().waiting).toEqual([`${MARK}\nProd or staging?`]);
  await arrive({ type: "posted", id: "e2", at: 3, file: "e2.md", text: `${MARK}\n_Reviewer edit: asks first_\n\nWhich region?\n\nReply check for msg-t2.` });
  expect(answers().waiting).toEqual([`${MARK}\nWhich region?`, `${MARK}\nProd or staging?`]);
  expect(answers()).toEqual(answers([...events()]));
});

it("a question marked resolved stops waiting at once", async () => {
  const { answers, arrive, events } = await launched();
  expect(answers().waiting).toHaveLength(1);
  await arrive({ type: "posted", id: "r1", at: 2, file: "r1.md", text: "<!-- yoke:resolved msg-o1 -->\nWent with staging." });
  expect(answers().waiting).toEqual([]);
  expect(answers()).toEqual(answers([...events()]));
});

it("a reaction shows at once, and leaves the question waiting", async () => {
  const { answers, arrive, events } = await launched();
  expect(answers().reactions).toEqual([]);
  await arrive({ type: "reaction", id: "x1", at: 2, target: "posted|o1", emoji: "👍", on: true, author: { name: "Sam", role: "guest", id: "u_sam" } });
  expect(answers().reactions).toEqual([["👍", ["Sam"]]]);
  expect(answers().waiting).toHaveLength(1);
  expect(answers()).toEqual(answers([...events()]));
});

it("an undelivered note that arrives waits on the person only when they sent the request", async () => {
  const { answers, arrive, events } = await launched();
  const { itemsIn } = await import("./attention");
  const { HOST, pickupDoubted } = await import("./thread");
  const before = answers().waiting;
  const yoke = { name: "Yoke", project: "p" };
  const note = (request: string, at: number, to: { name: string; project: string; person?: true }) =>
    ({ type: "agent_chat", id: `not-delivered-${request}`, at, from: yoke, to, reply_to: request, is_final: true, text: `${MARK}\nAgent message was not delivered.` });
  const notified = () => itemsIn(events(), HOST, "AD").map((i) => i.key).filter((k) => k.includes("not-delivered-"));
  const dragon = { name: "Dragon", project: "p" };
  await arrive({ type: "agent_chat", id: "r1", at: 2, from: dragon, to: { name: "AP", project: "q" }, text: "@AP run the relay check" });
  await arrive(note("r1", 3, dragon));
  expect(events().map((e) => e.id)).toContain("not-delivered-r1");
  expect(answers().waiting).toEqual(before);
  expect(notified()).toEqual([]);
  expect(pickupDoubted(events(), "r1")).toBe(false);
  const person = { name: "DROdio", project: "p", person: true as const };
  await arrive({ type: "agent_chat", id: "r2", at: 4, from: person, to: { name: "AP", project: "q" }, text: "@AP deploy it" }, note("r2", 5, person));
  // Their own request also settles the older question, as anything they send does.
  expect(answers().waiting).toEqual([`${MARK}\nAgent message was not delivered.`]);
  expect(notified()).toEqual(["agent_chat|not-delivered-r2"]);
  expect(answers()).toEqual(answers([...events()]));
});

it("a thread grown in place is worked out again", async () => {
  const thread = await import("./thread");
  const list: import("./thread").ChatEvent[] = [asked];
  expect(thread.waitingAsks(list, thread.HOST, new Set())).toHaveLength(1);
  list.push({ type: "sent", id: "m1", at: 2, text: "Staging.", to: "p", label: "AD" });
  expect(thread.waitingAsks(list, thread.HOST, new Set())).toEqual([]);
  expect(thread.turns(list).map((t) => t.id)).toEqual(["o1", "m1"]);
});

it("a kept answer is asked again when who is asking, or what they can reach, changes", async () => {
  const thread = await import("./thread");
  // An agent's question, then a message of the host's to no agent: that closes it only for an
  // agent the host can't write to any more.
  const list: import("./thread").ChatEvent[] = [
    { type: "agent_chat", id: "a1", at: 1, from: { name: "AP", project: "p" }, to: { name: "Me", project: "p" }, text: `${MARK}\nWhich branch?` },
    { type: "sent", id: "m1", at: 2, text: "Thanks all.", to: "p", label: "AD" },
  ];
  const waiting = (reachable: Set<string>) => thread.waitingAsks(list, thread.HOST, reachable).map((e) => e.id);
  expect(waiting(new Set())).toEqual([]);
  expect(waiting(new Set(["AP"]))).toEqual(["a1"]);
  expect(waiting(new Set())).toEqual([]);
  // The same names in a new set are the same question.
  expect(waiting(new Set(["AP"]))).toEqual(["a1"]);
  // A guest asking of the same thread wrote nothing, so the question waits on them too.
  expect(thread.waitingAsks(list, { name: "Sam", role: "guest", id: "u_sam" }, new Set()).map((e) => e.id)).toEqual(["a1"]);
});

it("logs a slow redraw once a minute, with the thread's size, the time spent building it and whether the window showed, and none of its words", async () => {
  const { noteDraw } = await import("./chat");
  app.call.mockResolvedValue(null);
  noteDraw(900, 28000, 700, false, 0);
  noteDraw(1500, 28000, 1200.4, false, 1000);
  noteDraw(4000, 28000, 100, false, 30_000);
  noteDraw(2000, 28100, 40, true, 62_000);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "log_ui")).toEqual([
    ["log_ui", { line: "slow redraw: 1500 ms, 28000 events in the thread on screen, 1200 ms building it, window showing" }],
    ["log_ui", { line: "slow redraw: 2000 ms, 28100 events in the thread on screen, 40 ms building it, window hidden" }],
  ]);
});

it("keeps each event it shows when a room's thread comes whole, by a push or a poll", async () => {
  const { chat, events } = await launched();
  const first = events()[0];
  const whole = (...ids: string[]) => structuredClone([asked, ...ids.map((id) => ({ ...asked, id, file: `${id}.md` }))]);
  chat.replaceThread("p", whole("o2"));
  expect(events().map((e) => e.id)).toEqual(["o1", "o2"]);
  expect(events()[0]).toBe(first);
  // A joined room's answer: the whole thread, with no cursor.
  app.call.mockImplementation(async (cmd: string) => (cmd === "chat_poll" || cmd === "chat_outbox" ? { events: whole("o2", "o3"), errors: [], agent_requests: [], cursor: null, full: true } : null));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(events().map((e) => e.id)).toEqual(["o1", "o2", "o3"]);
  expect(events()[0]).toBe(first);
});
