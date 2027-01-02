// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const call = vi.fn(async (): Promise<unknown> => null);
const state = { role: "host", projects: [p], joined: [] as unknown[], selected: "p" as string | null, view: "catchup", status: new Map<string, unknown>(), beads: new Map(), rooms: new Map(), mode: { kind: "view" } as { kind: string } };
const app = {
  call, state, render: vi.fn(), refreshProject: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(), inboxShown: () => state.mode.kind === "inbox", selectedProject: () => p, select: vi.fn(),
  setView: vi.fn((view: string) => { state.view = view; app.render(); }),
  setMode: vi.fn((mode: { kind: string }) => { state.mode = mode; app.render(); }),
};
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
let kept: Record<string, string> = {};
vi.stubGlobal("localStorage", { getItem: (k: string) => kept[k] ?? null, setItem: (k: string, v: string) => { kept[k] = v; }, removeItem: (k: string) => { delete kept[k]; } });

const sent = (id: string, at: number, text: string, over: object = {}) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...over });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final: true, text });
const ASK = "<!-- yoke:needs-answer -->\nShip on Monday?";
const events = [
  sent("w", 1, "Draft the announcement"),
  sent("d", 2, "Which plan?"), answer("d", 3, "Unblocked task-ab1: I decided to use the small plan."),
  sent("a", 4, "Is the page ready?"), answer("a", 5, ASK),
];
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };

async function start(thread: object[] = events) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { threadPanel } = await import("./threadPanel");
  const page = await import("./catchUpView");
  const { withBuildBar } = await import("./toolbar");
  chat.threads.set("p", thread as never);
  chat.beadNeedsYou.set("p", new Set());
  app.render.mockImplementation(() => {
    page.leaveCatchUp();
    const main = state.view === "catchup" ? page.catchUpView(p as never) : state.view === "chat" ? chatView(p as never) : document.createElement("main");
    if (state.view === "board") main.className = "board";
    document.body.replaceChildren(...[withBuildBar(main, p as never), state.view === "chat" ? threadPanel(p as never, "") : null].filter((x) => x !== null));
  });
  app.render();
  await flush();
  return { chat, page };
}
const list = (name: string) => [...document.querySelectorAll<HTMLElement>(`section[aria-label="${name}"] .catch-up-item`)];
const words = (name: string) => list(name).map((r) => r.querySelector(".threads-about")!.textContent);
const back = () => document.querySelector<HTMLButtonElement>(".catch-up-back");

beforeAll(async () => { await start(); }, 60_000);
afterEach(() => { vi.useRealTimers(); });
beforeEach(() => {
  call.mockImplementation(async () => null);
  vi.resetModules();
  kept = { "yoke.threads-read.p": JSON.stringify({ since: 0, at: {} }) };
  Object.assign(state, { role: "host", joined: [], relayUp: false, view: "catchup", mode: { kind: "view" } });
  call.mockClear();
  document.body.replaceChildren();
});

it("lists what waits on the person, what they wait for, and what was decided", async () => {
  await start();
  expect(words("Your turn")).toEqual(["AD: Ship on Monday?"]);
  expect(words("Waiting on others")).toEqual(["Draft the announcement"]);
  expect(words("Decisions and updates")).toEqual(["AD: Unblocked task-ab1: I decided to use the small plan."]);
  expect(list("Decisions and updates")[0].textContent).toContain("Decision");
});

it("lists a thread between other people while the person follows it", async () => {
  const kim = { author: { id: "m9", name: "Kim", role: "guest" } };
  await start([sent("k", 1, "Which photo?", kim), answer("k", 2, "The one from the workshop.")]);
  const { followThread } = await import("../threadOpen");
  expect(words("Decisions and updates")).toEqual([]);
  followThread("p", "host", "k", true);
  app.render();
  expect(words("Decisions and updates")).toEqual(["AD: The one from the workshop."]);
  followThread("p", "host", "k", false);
  app.render();
  expect(words("Decisions and updates")).toEqual([]);
});

it("opens the question itself, and coming back finds it read but still waiting", async () => {
  await start();
  expect(list("Your turn")[0].textContent).toContain("New");
  list("Your turn")[0].click();
  await flush();
  expect(state.view).toBe("chat");
  expect(document.querySelector('.thread-panel [data-msg="a#0"]')!.textContent).toContain("Ship on Monday?");
  back()!.click();
  await flush();
  expect(state.view).toBe("catchup");
  expect(words("Your turn")).toEqual(["AD: Ship on Monday?"]);
  expect(list("Your turn")[0].textContent).not.toContain("New");
  expect(document.activeElement).toBe(list("Your turn")[0]);
});

it("sends and changes nothing by looking or going to a message", async () => {
  await start();
  for (const name of ["Your turn", "Waiting on others", "Decisions and updates"]) {
    list(name)[0].click();
    await flush();
    back()!.click();
    await flush();
  }
  const wrote = (call.mock.calls as unknown as [string][]).map(([cmd]) => cmd).filter((cmd) => /(^|_)(send|record|cancel|answer|act|save|update|close|approve)(_|$)/.test(cmd));
  expect(wrote).toEqual([]);
});

it("drops the question once it is answered", async () => {
  const { chat } = await start();
  chat.threads.set("p", [...events, sent("yes", 6, "Yes")] as never);
  app.render();
  expect(list("Your turn")).toEqual([]);
  expect(document.querySelector('section[aria-label="Your turn"]')!.textContent).toContain("No question or task waits on you.");
});

it("lists the tasks that need the Owner, and doesn't say nothing waits before they are read", async () => {
  const { chat } = await start([sent("x", 1, "Hi"), answer("x", 2, "Hello.")]);
  chat.beadNeedsYou.delete("p");
  app.render();
  expect(document.body.textContent).toContain("Yoke hasn't read this project's tasks yet");
  expect(document.body.textContent).not.toContain("No question or task waits on you.");
  chat.beadNeedsYou.set("p", new Set(["y-1"]));
  chat.beadMarks.set("p", new Map([["y-1", { epic: false }]]) as never);
  app.render();
  expect(list("Your turn")).toHaveLength(1);
  list("Your turn")[0].click();
  expect(state.view).toBe("board");
  expect(back()).not.toBeNull();
});

it("shows every question, and the other lists ten at a time, as many as before on the way back", async () => {
  const many = Array.from({ length: 25 }, (_, i) => sent(`m${i}`, i + 1, `Ask ${i}`));
  const asks = Array.from({ length: 12 }, (_, i) => ({ type: "posted", id: `q${i}`, at: 30 + i, file: `q${i}.md`, text: `<!-- yoke:needs-answer -->\nQuestion ${i}?` }));
  await start([...many, ...asks]);
  expect(list("Your turn")).toHaveLength(12);
  expect(list("Waiting on others")).toHaveLength(10);
  [...document.querySelectorAll<HTMLButtonElement>(".catch-up button")].find((b) => b.textContent === "Show 10 more")!.click();
  expect(list("Waiting on others")).toHaveLength(20);
  list("Waiting on others")[15].click();
  await flush();
  back()!.click();
  await flush();
  expect(list("Waiting on others")).toHaveLength(20);
  expect(document.activeElement).toBe(list("Waiting on others")[15]);
});

it("takes the way back off once the person goes elsewhere", async () => {
  const { page } = await start();
  list("Waiting on others")[0].click();
  expect(back()).not.toBeNull();
  app.setView("library");
  app.setView("chat");
  expect(back()).toBeNull();
  // To another project's chat and back, too.
  app.setView("catchup");
  await flush();
  list("Waiting on others")[0].click();
  expect(back()).not.toBeNull();
  state.selected = "other";
  page.leaveCatchUp();
  state.selected = "p";
  app.render();
  expect(back()).toBeNull();
});

const room = (over: object = {}) => ({ room: "p", member: "m1", name: "Sam", connected: true, host_online: true, admitted: true, access: "owner", removed: false, problem: null, omitted_beads: 0, outbox: [], ...over });
it("gives an invited Admin who hosts nothing their own turn, and their message that waits for an Approve", async () => {
  Object.assign(state, { role: "guest", joined: [room({ outbox: [{ id: "o1", text: "Please add a page", at: 9, ack: { status: "held" } }] })] });
  const sam = { author: { role: "guest", id: "m1", name: "Sam" } };
  const { chat } = await start([sent("s", 1, "Ready?", sam), answer("s", 2, ASK), sent("t", 3, "Not Sam's"), answer("t", 4, "Fine.")]);
  expect(words("Your turn")).toEqual(["AD: Ship on Monday?"]);
  expect(words("Waiting on others")).toEqual(["Please add a page"]);
  expect(list("Waiting on others")[0].textContent).toContain("Waiting for an Approve");
  expect(words("Decisions and updates")).toEqual([]);
  // Their tasks aren't looked at here, so nothing is said of them.
  chat.threads.set("p", []);
  app.render();
  expect(document.querySelector('section[aria-label="Your turn"] .note')!.textContent).toBe("No question waits on you.");
});

const go = async (row: HTMLElement) => { row.click(); await flush(); };

it("keeps the opened row when something newer pushes it past what is shown", async () => {
  const many = Array.from({ length: 12 }, (_, i) => sent(`m${i}`, i + 1, `Ask ${i}`));
  const { chat } = await start(many);
  expect(words("Waiting on others")[9]).toBe("Ask 2");
  await go(list("Waiting on others")[9]);
  chat.threads.set("p", [...many, sent("n", 50, "Newer")] as never);
  await go(back()!);
  expect(document.activeElement!.textContent).toContain("Ask 2");
});

it("comes back to a decision after its thread went on", async () => {
  const { chat } = await start();
  await go(list("Decisions and updates")[0]);
  chat.threads.set("p", [...events, answer("d", 9, "The plan is bought.")] as never);
  await go(back()!);
  expect(words("Decisions and updates")).toEqual(["AD: The plan is bought.", "AD: Unblocked task-ab1: I decided to use the small plan."]);
  expect(document.activeElement).toBe(list("Decisions and updates")[1]);
});

it("opens a question asked in an Inbox card over the page, which stays", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  await start([sent("c", 1, "About the plan", { context: encodeCardChat({ card: "task|p|y-1", about: "Plan" }) }), answer("c", 2, ASK)]);
  await go(list("Your turn")[0]);
  const { inboxCardOverlay } = await import("./inboxCard");
  expect(inboxCardOverlay()!.textContent).toContain("Ship on Monday?");
  expect(state).toMatchObject({ view: "catchup", mode: { kind: "view" } });
  // It goes with the page.
  app.setView("library");
  expect(inboxCardOverlay()).toBeNull();
});

it("never says nothing waits while someone waits to be let in or a message wasn't sent", async () => {
  await start([sent("x", 1, "Hi"), { type: "delivery", id: "x", at: 2, attempt: 1, state: "refused" }]);
  expect(words("Your turn")).toEqual(["Hi"]);
  expect(list("Your turn")[0].textContent).toContain("Not sent");
  expect(list("Waiting on others")).toEqual([]);
  const { chat } = await import("../chat");
  chat.threads.set("p", []);
  Object.assign(state, { relayUp: true });
  call.mockImplementation(async (...args: unknown[]) => (args[0] === "room_view" ? { online: true, held: [], members: [{ id: "m1", name: "Sam", admitted: false }], requests: [] } : null));
  app.render();
  await flush();
  const yours = document.querySelector('section[aria-label="Your turn"]')!;
  expect(yours.textContent).toContain("1 person waits to be let in");
  expect(yours.textContent).not.toContain("No question or task waits on you.");
});

it("says when the checklist couldn't be read", async () => {
  Object.assign(state, { relayUp: false });
  call.mockImplementation(async (...args: unknown[]) => { if (args[0] === "hands_list") throw new Error("no"); return null; });
  await start([sent("x", 1, "Hi"), answer("x", 2, "Hello.")]);
  app.render();
  expect(document.querySelector('section[aria-label="Your turn"]')!.textContent).toContain("Your checklist couldn't be fully checked.");
});

it("doesn't guess who has a message that was handed on", async () => {
  await start([sent("x", 1, "Hi"), { ...answer("x", 2, "<!-- yoke:front-desk-receipt -->\nNo researcher could take this."), is_final: false }]);
  expect(list("Waiting on others")[0].textContent).toContain("No answer yet");
});

it("leaves a change the Inbox couldn't save to the Inbox", async () => {
  const item = { id: "h1", project: "p", source: "chat/x", need: { title: "Pay the invoice", steps: ["Pay it"] }, done: false, active: true };
  call.mockImplementation(async (...args: unknown[]) => { if (args[0] === "hands_set_done") throw new Error("no"); return args[0] === "hands_list" ? { items: [item] } : null; });
  await start([sent("x", 1, "Hi"), answer("x", 2, "Hello.")]);
  const { handsSection } = await import("./hands");
  const yours = () => document.querySelector('section[aria-label="Your turn"]')!.textContent;
  expect(yours()).toContain("1 thing only you can do");
  [...handsSection()!.querySelectorAll("button")].find((b) => b.textContent === "Mark handled")!.click();
  await flush();
  expect(handsSection()!.textContent).toContain("That change wasn't saved.");
  app.render();
  expect(yours()).not.toContain("wasn't saved");
});

it("leaves out a task whose request is marked handled, until it is put back", async () => {
  const item = (done: boolean) => ({ items: [{ id: "h1", project: "p", source: "task/p/y-1", need: { title: "Sign in", steps: ["Sign in"] }, done, active: true }] });
  call.mockImplementation(async (...args: unknown[]) => (args[0] === "hands_list" ? item(true) : args[0] === "hands_set_done" ? item(false) : null));
  const { chat } = await start([sent("x", 1, "Hi"), answer("x", 2, "Hello.")]);
  chat.beadNeedsYou.set("p", new Set(["y-1", "y-2"]));
  chat.beadMarks.set("p", new Map([["y-1", { epic: false }], ["y-2", { epic: false }]]) as never);
  app.render();
  await flush();
  app.render();
  expect(words("Your turn")).toEqual(["y-2"]);
  const { handledHands } = await import("./hands");
  await handledHands()[0].putBack();
  expect([...words("Your turn")].sort()).toEqual(["y-1", "y-2"]);
});

it.each(["at the next draw", "by itself, a minute on"])("lists a task marked handled again once it asks something else, with the Inbox never opened: %s", async (when) => {
  if (when !== "at the next draw") vi.useFakeTimers({ shouldAdvanceTime: true });
  const note = (why: string) => `Unblock:\nThe blocker: ${why}\nProposed fix: Merge it.\nWhat you can do: Approve it.`;
  const ask = (why: string) => note(why).replace(/\n/g, " ");
  const item = { id: "h1", project: "p", source: "task/p/y-1", need: { title: "Approve", steps: ["Approve it"] }, done: true, active: true, ask: ask("The old one.") };
  let now = "The old one.";
  call.mockImplementation(async (...args: unknown[]) => (args[0] === "hands_list" ? { items: [item] } : args[0] === "bead_blocked_comments" ? { "y-1": [{ author: "kim", text: note(now), created_at: "2026-12-24T10:00:00Z" }] } : null));
  const { chat } = await start([sent("x", 1, "Hi"), answer("x", 2, "Hello.")]);
  chat.beadNeedsYou.set("p", new Set(["y-1"]));
  chat.beadMarks.set("p", new Map([["y-1", { epic: false }]]) as never);
  for (let i = 0; i < 2; i++) { app.render(); await flush(); }
  expect(words("Your turn")).toEqual([]);
  now = "A new one.";
  if (when === "at the next draw") {
    (await import("./mergeApprovals")).rereadMergeAsks("p");
    for (let i = 0; i < 2; i++) { app.render(); await flush(); }
  } else await vi.advanceTimersByTimeAsync(61_000);
  expect(words("Your turn")).toEqual(["y-1"]);
});

it("says when the messages couldn't be read", async () => {
  const { chat } = await start();
  chat.threads.delete("p");
  app.render();
  expect(document.querySelector(".catch-up")!.textContent).toBe("Loading…");
  chat.sendError.set("p", "couldn't load this thread: no");
  app.render();
  expect(document.querySelector(".catch-up")!.textContent).toBe("Yoke couldn't read this project's messages.");
});

it("isn't offered to someone waiting to be let in", async () => {
  const { page } = await start();
  Object.assign(state, { role: "guest", joined: [room({ admitted: false })] });
  expect(page.catchUpShown(p as never)).toBe(false);
});
