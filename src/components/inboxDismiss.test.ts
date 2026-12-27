// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { NEEDS_ANSWER_MARKER, type ChatEvent } from "../thread";
import type { Dismissed } from "../inboxDismissLogic";

type Item = { key: string; ask: string | null; title: string };
/** The core's file and log, which outlive the window. */
const core = vi.hoisted(() => ({
  items: new Map<string, { key: string; ask: string | null; at: number; title: string }>(),
  calls: [] as string[],
  fail: false,
  hold: null as Promise<void> | null,
  hands: [] as object[],
  comments: {} as Record<string, { author: string; text: string; created_at: string }[]>,
}));
const app = vi.hoisted(() => ({
  state: { role: "host", loaded: true, projects: [] as object[], status: new Map<string, object>(), mode: { kind: "inbox" }, view: "chat", selected: "p" as string | null },
  render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(),
  inboxShown: () => app.state.mode.kind === "inbox",
  call: vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    core.calls.push(cmd);
    if (cmd === "host_name") return "Dan";
    if (cmd === "hands_set_done") core.hands = core.hands.map((i) => ({ ...i, done: args!.done }));
    if (cmd === "hands_set_done" || cmd === "hands_list" || cmd === "hands_refresh") return { items: core.hands };
    if (cmd === "bead_blocked_comments") return structuredClone(core.comments);
    if (!cmd.startsWith("inbox_dismiss")) return null;
    // Only the first call waits: a later one that didn't queue behind it would overtake it.
    const hold = core.hold;
    core.hold = null;
    if (hold) await hold;
    if (core.fail) throw new Error("disk full");
    if (cmd === "inbox_dismiss") {
      for (const item of args!.items as Item[]) {
        if (args!.dismissed) core.items.set(item.key, { ...item, at: Date.now() });
        else core.items.delete(item.key);
      }
    }
    if (cmd === "inbox_dismissed_end") for (const o of args!.over as { key: string; at: number; ask?: string }[]) {
      const d = core.items.get(o.key);
      if (d?.at !== o.at) continue;
      if (o.ask) d.ask = o.ask;
      else core.items.delete(o.key);
    }
    return structuredClone([...core.items.values()]);
  }),
}));
vi.mock("../app", () => app);
vi.mock("../board", () => ({ landOn: vi.fn(), openBead: vi.fn() }));
const chat = vi.hoisted(() => ({ threads: new Map<string, ChatEvent[]>(), viewer: { name: "", role: "host" }, beadIds: new Map(), beadMarks: new Map(), beadNeedsYou: new Map<string, Set<string>>(), sendError: new Map() }));
vi.mock("../chat", () => ({
  chat,
  savedThread: (id: string) => chat.threads.get(id),
  writableAgents: () => new Set<string>(),
  notedBeads: () => [{ id: "t-m", title: "Land the composer", status: "blocked", labels: ["needs-you"], dependencies: [] }],
  beadTitle: (_p: string, id: string) => ({ "t-1": "Approve the release", "t-m": "Land the composer" })[id],
  beadPriority: () => null, sendMessage: vi.fn(), sendToLead: vi.fn(), tellConcierge: vi.fn(), threadTurns: () => [],
}));
vi.mock("./channelsPanel", () => ({ channelOfMessage: async () => false, forChosenPeople: () => false, showChannel: vi.fn(), onLeaving: vi.fn() }));
vi.mock("./beadChip", () => ({ beadChip: (id: string) => id }));
vi.mock("./markdownView", () => ({ markdown: (text: string) => [text] }));
vi.mock("./prPill", () => ({ prPill: () => null }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: (p: string) => [...(chat.beadNeedsYou.get(p) ?? [])] }));
const handles = vi.hoisted(() => ({ own: [] as string[] }));
vi.mock("./chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn(), ownHandles: () => handles.own, selfHandles: () => [] }));
vi.mock("./agentChatLogPanel", () => ({ agentChatLogOpen: () => false }));
vi.mock("./liveView", () => ({ liveCook: () => null, openLive: vi.fn() }));
vi.mock("../attention", async (original) => ({ ...(await original<object>()), tellAboutTask: vi.fn() }));
const outside = vi.hoisted(() => ({ light: null as { color: string; why: string } | null, facts: [] as string[], unread: [] as string[], held: [] as object[] }));
vi.mock("../statusLights", () => ({ redFacts: () => outside.facts, unreadFacts: () => new Set(outside.unread), lightOf: () => null, lightBesidesInbox: () => outside.light }));
vi.mock("../room", () => ({ heldRequests: () => outside.held, answerHeld: vi.fn(async () => null) }));

type Ask = { id: string; agent: string; question: string; options: string[]; optional?: boolean };
const live = vi.hoisted(() => ({ read: new Set<string>(), open: new Map<string, Ask[]>(), closed: new Map<string, Ask[]>(), sending: new Set<string>(), note: new Map<string, string>() }));
vi.mock("../agentPrompts", () => ({ prompts: live, answerPrompt: vi.fn(), inOrder: (x: Ask[]) => x, shownName: (_p: object, name: string) => name, realPrompts: (id: string) => (live.open.get(id) ?? []).filter((x) => !x.optional), listsPrompts: (id: string) => (live.open.get(id) ?? []).some((x) => !x.optional) || live.closed.has(id) }));
const dms = vi.hoisted(() => new Map<string, object>());
vi.mock("../dm", () => ({ dmLists: dms, dmName: () => "Bea", openDm: vi.fn(), refreshDms: vi.fn() }));

const PROJECT = { id: "p", name: "Yoke", chief: "AD", kitchen: { host: "local" } };
const question = (text: string, at = Date.now()): ChatEvent => ({ type: "posted", id: `q${at}`, at, file: "g", text: `${NEEDS_ANSWER_MARKER}\n${text}` });
const unblock = (text: string, at = Date.now()) => ({ author: "AD", text: `Unblock: ${text}`, created_at: new Date(at).toISOString() });
const news = (id: string, at: number) => localStorage.setItem("yoke.inbox.tasks", JSON.stringify([{ project: "p", id, title: "Rotate the key", to: "blocked", why: "accountable", at }]));

const SENT: ChatEvent = { type: "sent", id: "s1", at: 10, text: "Ship it", to: "p", label: "AD" };
const read = (k: string) => localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k, n: 1 } } }));
const dm = (when: number, text: string) => dms.set("p", { conversations: [{ with: "u1", unread: 1, last: { when, text } }] });

/** Start a window: every module fresh, as after a restart, with what is on disk kept. */
async function open() {
  vi.resetModules();
  const { loadDismissed } = await import("../inboxDismissed");
  const { inboxView, inboxBadge } = await import("./inboxView");
  await loadDismissed();
  const settle = async () => { for (let i = 0; i < 4; i++) { inboxBadge(); draw(); await new Promise((r) => setTimeout(r)); } };
  const draw = () => { document.body.replaceChildren(inboxView()); };
  await settle();
  return { settle, badge: inboxBadge, card: (await import("./inboxCard")).inboxCardOverlay };
}
const $ = (css: string) => document.querySelector<HTMLElement>(css);
const all = (css: string) => [...document.querySelectorAll<HTMLElement>(css)];
/** Pick what the Inbox lists: "" is unread, "dismissed" the dismissed ones too. */
function pick(value: "" | "dismissed") {
  const show = $(".inbox-filter-dismissed") as HTMLSelectElement;
  show.value = value;
  show.dispatchEvent(new Event("change"));
}
const dismissAll = () => all(".inbox-head button")[0] as HTMLButtonElement;
const dismissButtons = () => all(".inbox-dismiss");

beforeEach(() => {
  localStorage.clear();
  core.items.clear();
  Object.assign(core, { calls: [], fail: false, hold: null, hands: [], comments: {} });
  Object.assign(app.state, { role: "host", projects: [PROJECT], mode: { kind: "inbox" } });
  app.state.status = new Map([["p", { agents: [] }]]);
  chat.threads = new Map([["p", []]]);
  chat.beadNeedsYou = new Map([["p", new Set()]]);
  outside.light = null;
  outside.facts = [];
  outside.unread = [];
  handles.own = [];
  outside.held = [];
  live.read.clear();
  live.open.clear();
  live.closed.clear();
  dms.clear();
});

/** Each kind: how it comes to wait, and (where it can) how it comes to ask something new. */
const kinds: Record<string, { wait: () => void; anew?: () => void; prompt?: string }> = {
  question: { wait: () => chat.threads.set("p", [question("Deploy now?")]), anew: () => chat.threads.set("p", [question("Deploy to production instead?", Date.now() + 5)]) },
  "labelled task": { wait: () => { chat.beadNeedsYou.set("p", new Set(["t-1"])); core.comments = { "t-1": [unblock("approve the release", 1)] }; }, anew: () => (core.comments = { "t-1": [...core.comments["t-1"], unblock("approve the hotfix")] }) },
  "blocked task": { wait: () => news("t-2", Date.now() - 1_000), anew: () => news("t-2", Date.now() + 2) },
  "merge approval": { wait: () => { chat.beadNeedsYou.set("p", new Set(["t-m"])); core.comments = { "t-m": [unblock("\nThe blocker: It is medium risk.\nProposed fix: Merge PR #49.\nWhat you can do: Approve merging PR #49.", 1)] }; }, anew: () => core.comments["t-m"].push(unblock("\nThe blocker: It is medium risk.\nProposed fix: Merge PR #50.\nWhat you can do: Approve merging PR #50.")) },
  "checklist item": { wait: () => (core.hands = [{ id: "h1", project: "p", source: "reply/1", need: { title: "Sign in", steps: ["Open Settings."] }, done: false, active: true }]) },
  "held request": { wait: () => (outside.held = [{ project: PROJECT, held: { member: "u1", id: "r1", text: "Fix the header" }, who: "Bea", admitted: true }]), anew: () => (outside.held = [{ project: PROJECT, held: { member: "u1", id: "r2", text: "Fix the header" }, who: "Bea", admitted: true }]) },
  "on-screen choice": { wait: () => live.open.set("p", [{ id: "a1", agent: "AD", question: "Run the script?", options: ["Yes", "No"] }]), anew: () => live.open.set("p", [{ id: "a2", agent: "AD", question: "Run the other script?", options: ["Yes", "No"] }]) },
  "direct message": { wait: () => dm(10, "Are you there?"), anew: () => dm(20, "Are you there?") },
  mention: { wait: () => { read("sent|s1"); chat.threads.set("p", [SENT, { type: "posted", id: "m1", at: Date.now(), file: "g", text: "@Dan the build is green." }]); }, anew: () => chat.threads.get("p")!.push({ type: "posted", id: "m2", at: Date.now() + 5, file: "h", text: "@Dan the build is green." }) },
  reply: { wait: () => { read("sent|s1"); chat.threads.set("p", [SENT, { type: "reply", id: "s1", at: Date.now(), file: "f", seq: 1, is_final: true, text: "Shipped." }]); } },
  "unavailable approval": { wait: () => localStorage.setItem("yoke.inbox.mergeAsks", JSON.stringify([{ project: "gone", id: "t-9", title: "Land it", prs: [{ repo: "a/b", number: 9 }] }])) },
  "project row": { wait: () => { outside.facts = ["agent AD"]; outside.light = { color: "red", why: "AD is blocked" }; }, anew: () => { outside.facts = ["joining u7"]; outside.light = { color: "red", why: "Bea is waiting to join" }; } },
};

for (const [name, kind] of Object.entries(kinds)) {
  it(`${name}: Dismiss hides it at once, through a restart, until it is put back`, async () => {
    kind.wait();
    let w = await open();
    expect(w.badge()).toBe(1);
    expect(dismissButtons()).toHaveLength(1);
    expect(dismissButtons()[0].getAttribute("aria-label")).toMatch(/^Dismiss ./);
    dismissButtons()[0].click();
    // Before the core has answered.
    expect(w.badge()).toBe(0);
    await w.settle();
    expect(dismissButtons()).toHaveLength(0);
    expect($(".inbox-empty")?.textContent).toBe("Nothing else needs you right now.");

    w = await open();
    expect(w.badge()).toBe(0);
    // Unread items show by default; the dropdown lists the dismissed ones too.
    expect($(".inbox-dismissed")).toBeNull();
    pick("dismissed");
    await w.settle();
    expect($(".inbox-dismissed h2")?.textContent).toBe("Dismissed1");
    $(".inbox-put-back")!.click();
    expect(w.badge()).toBe(1);
    await w.settle();
    expect(dismissButtons()).toHaveLength(1);
    expect($(".inbox-dismissed")).toBeNull();
    // Nothing was written but the dismissal: no comment, label or answer.
    expect(core.calls.filter((c) => /write|send|set_done|dm_read|answer/.test(c))).toEqual([]);
  });

  if (kind.anew) it(`${name}: comes back when it asks something new`, async () => {
    kind.wait();
    let w = await open();
    dismissButtons()[0].click();
    await w.settle();
    expect(w.badge()).toBe(0);
    kind.anew!();
    w = await open();
    expect(w.badge()).toBe(1);
    expect(dismissButtons()).toHaveLength(1);
    // Nothing of its own but what the person did is left hiding it.
    dismissButtons()[0].click();
    await w.settle();
    expect(w.badge()).toBe(0);
  });
}

it("a repeat of the same question or Unblock note stays dismissed", async () => {
  chat.threads.set("p", [question("Deploy now?", 10)]);
  chat.beadNeedsYou.set("p", new Set(["t-1"]));
  core.comments = { "t-1": [unblock("approve the release", 1)] };
  let w = await open();
  for (const _ of [1, 2]) { dismissButtons()[0].click(); await w.settle(); }
  expect(w.badge()).toBe(0);
  chat.threads.set("p", [question("Deploy now?", 10), question("Deploy  now?", 20)]);
  core.comments["t-1"].push(unblock("approve the release"));
  w = await open();
  expect(w.badge()).toBe(0);
});

it("the badge counts a dismissed task's new ask with the Inbox closed", async () => {
  kinds["labelled task"].wait();
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  kinds["labelled task"].anew!();
  // A new window that only draws the sidebar.
  vi.resetModules();
  await (await import("../inboxDismissed")).loadDismissed();
  const { inboxBadge } = await import("./inboxView");
  for (let i = 0; i < 4; i++) { inboxBadge(); await new Promise((r) => setTimeout(r)); }
  expect(inboxBadge()).toBe(1);
});

it("an ask that stopped and came later in the same words is new", async () => {
  chat.beadNeedsYou.set("p", new Set(["t-1"]));
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  chat.beadNeedsYou.set("p", new Set());
  await w.settle();
  expect(core.items.size).toBe(0);
  chat.beadNeedsYou.set("p", new Set(["t-1"]));
  expect(w.badge()).toBe(1);
});

it("keeps a dismissal while what waits can't be read yet", async () => {
  chat.beadNeedsYou.set("p", new Set(["t-1"]));
  let w = await open();
  dismissButtons()[0].click();
  await w.settle();
  chat.beadNeedsYou = new Map();
  outside.light = null;
  w = await open();
  expect(core.items.size).toBe(1);
  chat.beadNeedsYou.set("p", new Set(["t-1"]));
  await w.settle();
  expect(w.badge()).toBe(0);
});

it("a project row stays dismissed when a restart first reads only part of why it needs the person", async () => {
  red("joining u7");
  let w = await open();
  dismissButtons()[0].click();
  await w.settle();
  // An agent at a prompt reads as blocked until its screen is read, and the room is read last.
  red("agent bee");
  outside.unread = ["joining"];
  w = await open();
  expect(core.items.size).toBe(1);
  red("joining u7");
  outside.unread = [];
  await w.settle();
  expect(w.badge()).toBe(0);
  // Once it needs nothing, the same reason later is new.
  red();
  await w.settle();
  outside.light = { color: "red", why: "Wren is waiting to join" };
  expect(w.badge()).toBe(1);
});

it("offers Undo right after, and says when a dismissal wasn't saved", async () => {
  kinds["project row"].wait();
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  const note = $(".inbox-dismissed-note")!;
  expect(note.textContent).toBe("Dismissed “AD is blocked”. Undo");
  note.querySelector("button")!.click();
  await w.settle();
  expect(w.badge()).toBe(1);
  expect($(".inbox-dismissed-note")).toBeNull();

  core.fail = true;
  dismissButtons()[0].click();
  await w.settle();
  expect(w.badge()).toBe(1);
  expect($(".inbox-dismissed-note")?.textContent).toBe("“AD is blocked” wasn't dismissed. Try again.");
});

it("an Undo that wasn't saved is offered again, for all it undoes", async () => {
  for (const name of ["checklist item", "project row"]) kinds[name].wait();
  const w = await open();
  dismissAll().click();
  await w.settle();
  core.fail = true;
  $(".inbox-dismissed-note button")!.click();
  await w.settle();
  const failed = [0, "2 items weren't put back. Try again. Put back"];
  expect([w.badge(), $(".inbox-dismissed-note")?.textContent]).toEqual(failed);
  for (let i = 0; i < 2; i++) {
    $(".inbox-dismissed-note button")!.click();
    await w.settle();
    expect([w.badge(), $(".inbox-dismissed-note")?.textContent]).toEqual(failed);
  }
  // The same dismissal made again reads the same as the first.
  core.fail = false;
  $(".inbox-dismissed-note button")!.click();
  await w.settle();
  dismissAll().click();
  await w.settle();
  core.fail = true;
  $(".inbox-dismissed-note button")!.click();
  await w.settle();
  expect([w.badge(), $(".inbox-dismissed-note")?.textContent]).toEqual(failed);
  core.fail = false;
  $(".inbox-dismissed-note button")!.click();
  await w.settle();
  expect([w.badge(), $(".inbox-dismissed-note")]).toEqual([2, null]);
});

it("a checklist item dismissed in the person's own panel has its Undo and its failure there, not in the Inbox", async () => {
  kinds["checklist item"].wait();
  const w = await open();
  const { handsIn } = await import("./hands");
  const { inboxView, noteInboxSeen } = await import("./inboxView");
  // As the window redraws: what was seen first, then what shows.
  const panel = async () => { for (let i = 0; i < 4; i++) { noteInboxSeen(); document.body.replaceChildren(...handsIn("p", () => null)); await new Promise((r) => setTimeout(r)); } };
  app.state.mode = { kind: "view" };
  await panel();
  dismissButtons()[0].click();
  await panel();
  expect([w.badge(), dismissButtons().length, $(".inbox-dismissed-note")?.textContent]).toEqual([0, 0, "Dismissed “Sign in”. Undo"]);
  expect(handsIn("other", () => null)).toEqual([]);
  $(".inbox-dismissed-note button")!.click();
  await panel();
  expect([w.badge(), $(".inbox-dismissed-note")]).toEqual([1, null]);

  core.fail = true;
  dismissButtons()[0].click();
  await panel();
  expect([w.badge(), $(".inbox-dismissed-note")?.textContent]).toEqual([1, "“Sign in” wasn't dismissed. Try again."]);
  core.fail = false;
  dismissButtons()[0].click();
  await panel();
  app.state.mode = { kind: "inbox" };
  noteInboxSeen();
  document.body.replaceChildren(inboxView());
  expect($(".inbox-dismissed-note")).toBeNull();

  // The same words in the Inbox are its own, with an Undo that works there.
  pick("dismissed");
  await w.settle();
  $(".inbox-put-back")!.click();
  await w.settle();
  dismissButtons()[0].click();
  await w.settle();
  expect($(".inbox-dismissed-note")?.textContent).toBe("Dismissed “Sign in”. Undo");
  $(".inbox-dismissed-note button")!.click();
  await w.settle();
  expect([w.badge(), $(".inbox-dismissed-note")]).toEqual([1, null]);
});

it("Undo pressed again after the item stopped waiting takes the note away and nothing else", async () => {
  kinds["on-screen choice"].wait();
  live.read.add("p");
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  // The window still shows it for a moment after.
  const undo = $(".inbox-dismissed-note button")!;
  live.open.delete("p");
  await w.settle();
  expect([core.items.size, $(".inbox-dismissed-note")]).toEqual([0, null]);
  const failed = vi.fn();
  process.on("uncaughtException", failed);
  undo.click();
  app.render.mockClear();
  undo.click();
  await new Promise((r) => setTimeout(r));
  process.off("uncaughtException", failed);
  expect(failed).not.toHaveBeenCalled();
  expect(app.render).toHaveBeenCalled();
  await w.settle();
  expect([$(".inbox-dismissed-note"), w.badge()]).toEqual([null, 0]);
});

/** Open the merge approval's card, whose own read finds the comments as they are now. */
async function openCard(w: Awaited<ReturnType<typeof open>>) {
  const base = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => (cmd === "bead_show" ? { bead: { id: "t-m", title: "Land the composer", status: "blocked", labels: ["needs-you"], dependencies: [] }, comments: structuredClone(core.comments["t-m"]) } : base(cmd, args)));
  $(".merge-review")!.click();
  await w.settle();
  app.call.mockImplementation(base);
  return { says: () => w.card()!.querySelector(".inbox-card-body")!.textContent, dismiss: () => [...w.card()!.querySelectorAll<HTMLButtonElement>(".inbox-card-actions button")].at(-1)!.click() };
}

it("a card's Dismiss is for the ask the card shows: a newer one read behind it stays listed", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000_000_000 });
  try {
    kinds["merge approval"].wait();
    const w = await open();
    const card = await openCard(w);
    kinds["merge approval"].anew!();
    vi.setSystemTime(Date.now() + 61_000);
    await w.settle();
    expect(card.says()).toContain("PR #49");
    card.dismiss();
    await w.settle();
    // Nothing went, so nothing says it did.
    expect([w.badge(), $(".inbox-dismissed-note")]).toEqual([1, null]);
  } finally { vi.useRealTimers(); }
});

it("a card that shows a newer ask than the list had dismisses that one", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000_000_000 });
  try {
    kinds["merge approval"].wait();
    const w = await open();
    kinds["merge approval"].anew!();
    const card = await openCard(w);
    expect(card.says()).toContain("PR #50");
    card.dismiss();
    await w.settle();
    expect(w.badge()).toBe(0);
    vi.setSystemTime(Date.now() + 61_000);
    await w.settle();
    expect(w.badge()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("a Put back that wasn't saved is tried again for that item alone, and the last Undo stays", async () => {
  for (const name of ["checklist item", "project row"]) kinds[name].wait();
  const w = await open();
  dismissAll().click();
  await w.settle();
  pick("dismissed");
  await w.settle();
  core.fail = true;
  $(".inbox-put-back")!.click();
  await w.settle();
  expect($(".inbox-dismissed-note")?.textContent).toBe("“Sign in” wasn't put back. Try again. Put back");
  core.fail = false;
  $(".inbox-dismissed-note button")!.click();
  await w.settle();
  expect([[...core.items.keys()], $(".inbox-dismissed-note")?.textContent]).toEqual([["project|p"], "Dismissed “AD is blocked”. Undo"]);
});

it.each([false, true])("a list read already out when a card's ask is dismissed brings the task back only with a newer one (%s)", async (newer) => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000_000_000 });
  try {
    kinds["merge approval"].wait();
    const w = await open();
    let old = structuredClone(core.comments);
    const base = app.call.getMockImplementation()!;
    let go = () => {};
    app.call.mockImplementation((cmd: string, args?: Record<string, unknown>) => (cmd === "bead_blocked_comments" ? new Promise((r) => (go = () => r(old))) : base(cmd, args)));
    vi.setSystemTime(Date.now() + 61_000);
    await w.settle();
    kinds["merge approval"].anew!();
    const card = await openCard(w);
    expect(card.says()).toContain("PR #50");
    card.dismiss();
    await w.settle();
    if (newer) old = { "t-m": [...core.comments["t-m"], unblock("rotate the key first")] };
    go();
    app.call.mockImplementation(base);
    await w.settle();
    expect([w.badge(), core.items.size]).toEqual(newer ? [1, 0] : [0, 1]);
  } finally { vi.useRealTimers(); }
});

it("a failed Put back of an item that then stops waiting has nothing left to say", async () => {
  kinds["on-screen choice"].wait();
  live.read.add("p");
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  core.fail = true;
  $(".inbox-dismissed-note button")!.click();
  await w.settle();
  expect($(".inbox-dismissed-note")?.textContent).toContain("wasn't put back");
  core.fail = false;
  live.open.delete("p");
  await w.settle();
  expect([core.items.size, $(".inbox-dismissed-note")]).toEqual([0, null]);
});

it("a dismissal that wasn't saved doesn't take the Undo of the next one, which was", async () => {
  for (const name of ["checklist item", "project row"]) kinds[name].wait();
  const w = await open();
  const base = app.call.getMockImplementation()!;
  let first = true;
  app.call.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "inbox_dismiss" && first) { first = false; throw new Error("disk full"); }
    return base(cmd, args);
  });
  const [one, two] = dismissButtons();
  one.click();
  two.click();
  await w.settle();
  app.call.mockImplementation(base);
  expect([[...core.items.keys()], $(".inbox-dismissed-note")?.textContent]).toEqual([["project|p"], "“Sign in” wasn't dismissed. Try again. Dismissed “AD is blocked”. Undo"]);
  $(".inbox-dismissed-note button")!.click();
  await w.settle();
  expect([w.badge(), $(".inbox-dismissed-note")]).toEqual([2, null]);
});

it("news of a task taken off the checklist isn't unread: no row shows it", async () => {
  news("t-2", 1);
  core.hands = [{ id: "h2", project: "p", source: "task/p/t-2", need: { title: "Rotate the key", steps: ["Open it."] }, done: true, active: true }];
  const w = await open();
  const { inboxUnreadCount } = await import("./inboxView");
  expect([w.badge(), inboxUnreadCount()]).toEqual([0, 0]);
  // Nor does a filter hide it.
  const show = $(".inbox-filter-project") as HTMLSelectElement;
  show.value = "p";
  show.dispatchEvent(new Event("change"));
  await w.settle();
  expect($(".inbox-empty")?.textContent).toBe("Nothing else needs you right now.");
  core.hands = [];
  await (await import("./hands")).refreshHands(true);
  expect([w.badge(), inboxUnreadCount()]).toEqual([1, 1]);
});

it("an Undo that fails after the person left the Inbox says so when they are back", async () => {
  kinds["project row"].wait();
  const w = await open();
  const { noteInboxSeen } = await import("./inboxView");
  dismissButtons()[0].click();
  await w.settle();
  core.fail = true;
  let go = () => {};
  core.hold = new Promise((r) => (go = r));
  $(".inbox-dismissed-note button")!.click();
  app.state.mode = { kind: "view" };
  noteInboxSeen();
  go();
  for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r)); noteInboxSeen(); }
  app.state.mode = { kind: "inbox" };
  await w.settle();
  expect([w.badge(), $(".inbox-dismissed-note")?.textContent]).toEqual([0, "“AD is blocked” wasn't put back. Try again. Put back"]);
  // Seen now, so leaving ends it.
  app.state.mode = { kind: "view" };
  noteInboxSeen();
  app.state.mode = { kind: "inbox" };
  await w.settle();
  expect($(".inbox-dismissed-note")).toBeNull();
});

it.each([true, false])("says nothing when a dismissal that wasn't saved was already undone (the Undo not saved either: %s)", async (both) => {
  kinds["project row"].wait();
  const w = await open();
  let go = () => {};
  core.hold = new Promise((r) => (go = r));
  core.fail = true;
  dismissButtons()[0].click();
  await new Promise((r) => setTimeout(r));
  document.body.replaceChildren((await import("./inboxView")).inboxView());
  $(".inbox-dismissed-note button")!.click();
  const base = app.call.getMockImplementation()!;
  if (!both) app.call.mockImplementation((cmd: string, args?: Record<string, unknown>) => { core.fail = false; return base(cmd, args); });
  go();
  await w.settle();
  app.call.mockImplementation(base);
  expect([w.badge(), $(".inbox-dismissed-note")]).toEqual([1, null]);
});

it("a reply's checklist item dismissed with its task stays dismissed once the task is finished", async () => {
  const task = { id: "h2", project: "p", source: "task/p/t-1", need: { title: "Approve", steps: ["Say yes."] }, done: false, active: true };
  const reply = { id: "h1", project: "p", source: "reply/1", need: { title: "Approve it", steps: ["Say yes."] }, done: false, active: true, task: "1" };
  core.hands = [reply, task];
  chat.beadNeedsYou.set("p", new Set(["t-1"]));
  let w = await open();
  dismissButtons()[0].click();
  await w.settle();
  expect(w.badge()).toBe(0);
  core.hands = [reply, { ...task, active: false }];
  chat.beadNeedsYou.set("p", new Set());
  w = await open();
  expect(w.badge()).toBe(0);
});

it("a message to the person's own agent, listed under any project, is among the dismissed under any too", async () => {
  app.state.projects = [PROJECT, { ...PROJECT, id: "j", name: "Joined", role: "guest", guest: true }];
  Object.assign(app.state, { joined: [{ room: "j", agent_asks: [{ id: "a1", agent: "Bot", text: "Please run it", name: "Bea", at: 1, waiting: true }] }] });
  try {
    const w = await open();
    const show = $(".inbox-filter-project") as HTMLSelectElement;
    show.value = "p";
    show.dispatchEvent(new Event("change"));
    await w.settle();
    dismissButtons()[0].click();
    await w.settle();
    pick("dismissed");
    await w.settle();
    expect(all(".inbox-dismissed-row .inbox-text").map((x) => x.textContent)).toEqual(["Please run it"]);
  } finally { Object.assign(app.state, { joined: [] }); }
});

it("a request that carries a picture is named by its words, never by the picture's data", async () => {
  const { requestItem } = await import("./inboxItems");
  const picture = "![Shot](data:image/png;base64,iVBORw0KGgo=)";
  const named = (text: string) => requestItem({ project: PROJECT, who: "Bea", held: { member: "m", id: "1", text } } as unknown as Parameters<typeof requestItem>[0]).title;
  expect([named(`${picture}\n\nLook at this`), named(picture)]).toEqual(["Bea: Look at this", "Bea: a picture"]);
});

it("a panel's Undo ends once the panel is closed", async () => {
  kinds["checklist item"].wait();
  await open();
  const { handsIn } = await import("./hands");
  const { noteInboxSeen } = await import("./inboxView");
  app.state.mode = { kind: "view" };
  noteInboxSeen();
  document.body.replaceChildren(...handsIn("p", () => null));
  dismissButtons()[0].click();
  for (let i = 0; i < 2; i++) noteInboxSeen();
  expect(handsIn("p", () => null)).toEqual([]);
});

it("an optional tip alone doesn't keep Only you can do on the page", async () => {
  live.open.set("p", [{ id: "tip", agent: "AD", question: "Teach auto mode?", options: ["Not now"], optional: true }, { id: "a1", agent: "AD", question: "Run it?", options: ["Yes"] }]);
  const w = await open();
  dismissAll().click();
  await w.settle();
  expect([w.badge(), all("[data-ask]").length, $(".inbox-empty")?.textContent]).toEqual([0, 0, "Nothing else needs you right now."]);
  expect((await import("./hands")).handsIn("p", () => null)).toEqual([]);
});

it("Undo pressed before the dismissal is saved still wins", async () => {
  kinds["project row"].wait();
  const w = await open();
  let go = () => {};
  core.hold = new Promise((r) => (go = r));
  dismissButtons()[0].click();
  await new Promise((r) => setTimeout(r));
  document.body.replaceChildren((await import("./inboxView")).inboxView());
  $(".inbox-dismissed-note button")!.click();
  expect(w.badge()).toBe(1);
  go();
  await w.settle();
  expect(w.badge()).toBe(1);
  expect(core.items.size).toBe(0);
});

it("lists everything, and says so, when what was dismissed can't be read", async () => {
  kinds["project row"].wait();
  core.fail = true;
  const w = await open();
  expect(w.badge()).toBe(1);
  expect($(".inbox-dismissed-note")?.textContent).toBe("What you dismissed couldn't be read, so everything is listed.");
  // One dismissed since is off the list, so that is no longer what to say.
  let go = () => {};
  core.fail = false;
  core.hold = new Promise((r) => (go = r));
  dismissButtons()[0].click();
  document.body.replaceChildren((await import("./inboxView")).inboxView());
  expect($(".inbox-dismissed-note")?.textContent).toBe("Dismissed “AD is blocked”. Undo");
  go();
  await w.settle();
});

it.each(["question", "blocked task", "merge approval"])("%s: its card has Dismiss as a link after Discuss, which hides it", async (name) => {
  kinds[name].wait();
  const w = await open();
  ($(".inbox-item") ?? $(".merge-review"))!.click();
  const card = w.card()!;
  document.body.append(card);
  const actions = [...card.querySelectorAll<HTMLButtonElement>(".inbox-card-actions button")];
  expect(actions.slice(-2).map((b) => b.textContent)).toEqual(["Discuss", "Dismiss"]);
  expect(actions.at(-1)!.classList.contains("link")).toBe(true);
  actions.at(-1)!.click();
  expect(w.card()).toBeNull();
  expect(w.badge()).toBe(0);
});

it("an agent's optional tip has no Dismiss of the Inbox's: nothing waits on it", async () => {
  live.open.set("p", [{ id: "tip", agent: "AD", question: "Teach auto mode?", options: ["Not now"], optional: true }, { id: "a1", agent: "AD", question: "Run it?", options: ["Yes"] }]);
  await open();
  expect(dismissButtons()).toHaveLength(1);
  expect(dismissButtons()[0].closest("[data-ask]")?.getAttribute("data-ask")).toBe("a1");
});

it("a dismissed choice that leaves its agent's screen shows no closed card, and one that wasn't dismissed does", async () => {
  const ask = (id: string) => ({ id, agent: "AD", question: `Run ${id}?`, options: ["Yes"] });
  live.open.set("p", [ask("a1"), ask("a2")]);
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  live.open.delete("p");
  live.closed.set("p", [ask("a1"), ask("a2")]);
  await w.settle();
  expect(all("[data-ask]").map((x) => x.getAttribute("data-ask"))).toEqual(["a2"]);
  expect(dismissButtons()).toHaveLength(0);
  live.closed.delete("p");
  await w.settle();
  expect(core.items.size).toBe(0);
});

it("Dismiss all takes off every item listed in one save, answers nothing, and one Undo brings all of them back", async () => {
  for (const name of ["question", "labelled task", "checklist item", "held request", "on-screen choice", "direct message", "unavailable approval", "project row"]) kinds[name].wait();
  const w = await open();
  expect([w.badge(), dismissAll().textContent, dismissAll().disabled]).toEqual([8, "Dismiss all", false]);
  core.calls = [];
  dismissAll().click();
  expect(w.badge()).toBe(0);
  await w.settle();
  expect(core.calls.filter((c) => /dismiss|write|send|set_done|dm_read|answer/.test(c))).toEqual(["inbox_dismiss"]);
  expect([dismissButtons().length, dismissAll().disabled, $(".inbox-dismissed-note")?.textContent]).toEqual([0, true, "Dismissed 8 items. Undo"]);
  $(".inbox-dismissed-note button")!.click();
  await w.settle();
  expect([w.badge(), core.items.size, $(".inbox-dismissed-note")]).toEqual([8, 0, null]);

  core.fail = true;
  dismissAll().click();
  await w.settle();
  expect([w.badge(), $(".inbox-dismissed-note")?.textContent]).toEqual([8, "8 items weren't dismissed. Try again."]);
});

it("Dismiss all under a filter dismisses only what the filter shows, and says so", async () => {
  app.state.projects = [PROJECT, { ...PROJECT, id: "p2", name: "Garden" }];
  chat.beadNeedsYou = new Map([["p", new Set(["t-1"])], ["p2", new Set(["t-1"])]]);
  const w = await open();
  const project = $(".inbox-filter-project") as HTMLSelectElement;
  project.value = "p2";
  project.dispatchEvent(new Event("change"));
  await w.settle();
  expect(dismissAll().textContent).toBe("Dismiss all shown");
  dismissAll().click();
  await w.settle();
  expect([...core.items.keys()]).toEqual(["task|p2|t-1"]);
  pick("dismissed");
  await w.settle();
  expect(all(".inbox-dismissed-row")).toHaveLength(1);
  // The list keeps to the project picked, as the rest of the Inbox does.
  ($(".inbox-filter-project") as HTMLSelectElement).value = "p";
  $(".inbox-filter-project")!.dispatchEvent(new Event("change"));
  await w.settle();
  expect(all(".inbox-dismissed-row")).toHaveLength(0);
});

it("the dropdown stays as it was picked through a restart, and a search looks through the dismissed ones too", async () => {
  kinds["project row"].wait();
  let w = await open();
  expect(($(".inbox-filter-dismissed") as HTMLSelectElement).selectedOptions[0].textContent).toBe("Unread");
  dismissButtons()[0].click();
  await w.settle();
  pick("dismissed");
  w = await open();
  expect(all(".inbox-dismissed-row")).toHaveLength(1);
  expect($(".inbox-empty")?.textContent).toBe("Nothing else needs you right now.");
  const { searchInbox, inboxView } = await import("./inboxView");
  searchInbox("blocked");
  expect(inboxView().querySelector<HTMLElement>(".inbox-dismissed")!.hidden).toBe(false);
  searchInbox("put back");
  expect(inboxView().querySelector<HTMLElement>(".inbox-dismissed")!.hidden).toBe(true);
  searchInbox("");
  await w.settle();
  pick("");
  await w.settle();
  expect($(".inbox-dismissed")).toBeNull();
});

it("what Yoke took off the checklist is listed with the dismissed ones, with why, and can be put back", async () => {
  core.hands = [{ id: "h1", project: "p", source: "reply/1", need: { title: "Sign in", steps: ["Open Settings."] }, done: true, active: true, settled: "You answered it in the chat." }];
  const w = await open();
  expect(w.badge()).toBe(0);
  pick("dismissed");
  await w.settle();
  expect($(".inbox-dismissed-row .inbox-text")?.textContent).toBe("Sign inYoke took this off: You answered it in the chat.");
  $(".inbox-put-back")!.click();
  await w.settle();
  expect(core.calls).toContain("hands_set_done");
  expect([w.badge(), dismissButtons().length, $(".inbox-dismissed")]).toEqual([1, 1, null]);
});

it("a search doesn't match the Dismiss button's own word", async () => {
  kinds["project row"].wait();
  await open();
  const { searchInbox, inboxView } = await import("./inboxView");
  searchInbox("dismiss");
  expect(inboxView().querySelector(".inbox-search-note")?.textContent).toContain("Nothing in the Inbox matches");
});

/** The row's reasons, with words that only count them. */
function red(...facts: string[]) {
  outside.facts = facts;
  outside.light = facts.length ? { color: "red", why: `${facts.length} reasons` } : null;
}
const blocked = (...names: string[]) => red(...names.map((n) => `agent ${n}`));

for (const fact of ["unreachable imac", "joining u7", "asking u7", "task t-1", "question q1"]) {
  it(`${fact.split(" ")[0]}: one dismissed that cleared while the row asked something else is new when it returns`, async () => {
    red(fact);
    let w = await open();
    dismissButtons()[0].click();
    await w.settle();
    expect(w.badge()).toBe(0);
    red("agent ant");
    await w.settle();
    expect(w.badge()).toBe(1);
    expect(core.items.size).toBe(0);
    red(fact);
    expect(w.badge()).toBe(1);
    // It came back while Yoke was closed.
    w = await open();
    expect(w.badge()).toBe(1);
  });

  it(`${fact.split(" ")[0]}: one dismissed that a restart finds cleared is new when it returns`, async () => {
    red(fact);
    let w = await open();
    dismissButtons()[0].click();
    await w.settle();
    red();
    outside.unread = [fact.split(" ")[0]];
    w = await open();
    // Not read yet: it may still hold.
    expect(core.items.size).toBe(1);
    outside.unread = [];
    await w.settle();
    expect(core.items.size).toBe(0);
    red(fact);
    await w.settle();
    expect(w.badge()).toBe(1);
  });
}

it("one of several dismissed reasons that cleared is new when it returns, through a restart or during one", async () => {
  const both = () => red("task t-1", "task t-2");
  both();
  let w = await open();
  dismissButtons()[0].click();
  await w.settle();
  red("task t-2");
  await w.settle();
  expect(w.badge()).toBe(0);
  both();
  await w.settle();
  expect(w.badge()).toBe(1);
  w = await open();
  expect(w.badge()).toBe(1);
  // Dismissed again, with t-1 clearing now and returning while Yoke is closed.
  dismissButtons()[0].click();
  await w.settle();
  red("task t-2");
  await w.settle();
  both();
  w = await open();
  expect(w.badge()).toBe(1);
});

it("a dismissed block that can't be read for a while is the same one when it is read again", async () => {
  blocked("ant");
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  red("unreachable imac");
  outside.unread = ["agent"];
  await w.settle();
  expect(w.badge()).toBe(1);
  blocked("ant");
  outside.unread = [];
  await w.settle();
  expect(w.badge()).toBe(0);
});

it("an answered choice's dismissal ends though another agent's screen can't be read", async () => {
  kinds["on-screen choice"].wait();
  const asked = live.open.get("p")!;
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  live.open.clear();
  live.closed.clear();
  await w.settle();
  expect(core.items.size).toBe(0);
  live.open.set("p", asked);
  expect(w.badge()).toBe(1);
});

it("another agent's block isn't taken for the one dismissed, though both read '1 agent is blocked'", async () => {
  blocked("ant");
  let w = await open();
  dismissButtons()[0].click();
  await w.settle();
  blocked("ant", "bee");
  await w.settle();
  expect(w.badge()).toBe(1);
  blocked("ant");
  await w.settle();
  expect(w.badge()).toBe(0);
  blocked("bee");
  await w.settle();
  expect(w.badge()).toBe(1);
  // The swap happened while Yoke was closed.
  w = await open();
  expect(w.badge()).toBe(1);
});

it("one of two dismissed blocks clearing stays quiet, and the same agent blocking again is new", async () => {
  blocked("ant", "bee");
  let w = await open();
  dismissButtons()[0].click();
  await w.settle();
  blocked("bee");
  await w.settle();
  expect(w.badge()).toBe(0);
  w = await open();
  expect(w.badge()).toBe(0);
  blocked("ant", "bee");
  await w.settle();
  expect(w.badge()).toBe(1);
});

it("the same on-screen choice asked again after a restart is new once the screens are read", async () => {
  kinds["on-screen choice"].wait();
  const asked = live.open.get("p")!;
  let w = await open();
  dismissButtons()[0].click();
  await w.settle();
  live.open.clear();
  live.closed.clear();
  w = await open();
  // Not read yet: it may still be there.
  expect(core.items.size).toBe(1);
  live.read.add("p");
  await w.settle();
  expect(core.items.size).toBe(0);
  live.open.set("p", asked);
  expect(w.badge()).toBe(1);
});

it("a dismissal made while the first read is out isn't undone by it", async () => {
  kinds["project row"].wait();
  vi.resetModules();
  const { loadDismissed, dismiss, isDismissed } = await import("../inboxDismissed");
  const { projectItem } = await import("./inboxItems");
  const item = projectItem({ project: "p", name: "Yoke", why: "AD is blocked" });
  let go = () => {};
  // The read is answered as things stood when it was asked, and arrives late.
  app.call.mockImplementationOnce(() => new Promise((r) => (go = () => r([]))));
  const read = loadDismissed();
  await new Promise((r) => setTimeout(r));
  dismiss([item], "");
  await new Promise((r) => setTimeout(r));
  go();
  await read;
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r));
  expect(isDismissed(item)).toBe(true);
});

it("a running window with the Inbox closed redraws when a dismissed task's notes are due", async () => {
  kinds["labelled task"].wait();
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  app.state.mode = { kind: "view" };
  expect(w.badge()).toBe(0);
  vi.useFakeTimers({ now: Date.now() });
  try {
    // The notes read before are a minute old: this draw reads them, and sets the next redraw.
    vi.setSystemTime(Date.now() + 61_000);
    w.badge();
    await vi.advanceTimersByTimeAsync(0);
    kinds["labelled task"].anew!();
    app.render.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(app.render).toHaveBeenCalled();
    w.badge();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.badge()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it("what the core keeps names the item without anyone's words", async () => {
  kinds.question.wait();
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  expect([...core.items.values()].map((d: Dismissed) => d.title)).toEqual(["A question in Yoke"]);
});

const undelivered = (about: string, at: number): ChatEvent => ({ type: "agent_chat", id: `not-delivered-${about}`, at, from: { name: "Yoke", project: "p" }, to: { name: "DROdio", project: "p", person: true }, text: `${NEEDS_ANSWER_MARKER}\nAgent message was not delivered. Check AP's live screen before submitting a new request.`, reply_to: about, is_final: true });

it("Yoke's notes about two messages are two items, though they read the same", async () => {
  chat.threads.set("p", [undelivered("r1", 10)]);
  const w = await open();
  expect(w.badge()).toBe(1);
  dismissButtons()[0].click();
  await w.settle();
  expect(w.badge()).toBe(0);
  chat.threads.set("p", [undelivered("r1", 10), undelivered("r2", 20)]);
  await w.settle();
  expect(w.badge()).toBe(1);
  expect(dismissButtons()).toHaveLength(1);
});

it("a dismissed line only the host sees stays marked as theirs, in the note and in the list, and no other is", async () => {
  chat.threads.set("p", [
    { type: "sent", id: "i1", at: 10, text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook it', to: "p", label: "AD" },
    { type: "reply", id: "i1", at: 20, file: "f", seq: 1, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nTuesday?` },
    question("Deploy now?", 30),
  ]);
  const w = await open();
  pick("dismissed");
  await w.settle();
  const dismissOne = async (words: string) => {
    dismissButtons().find((b) => b.getAttribute("aria-label")!.endsWith(words))!.click();
    await w.settle();
    return $(".inbox-dismissed-note")!.hasAttribute("data-host-only");
  };
  expect(await dismissOne("Deploy now?")).toBe(false);
  expect(await dismissOne("Tuesday?")).toBe(true);
  expect(all(".inbox-dismissed-row").map((r) => [r.querySelector(".inbox-text")!.textContent, r.hasAttribute("data-host-only")]).sort())
    .toEqual([["AD: Deploy now?", false], ["AD: Tuesday?", true]]);
});

it("a dismissed question stays dismissed when the Concierge is renamed", async () => {
  kinds.question.wait();
  const w = await open();
  dismissButtons()[0].click();
  await w.settle();
  app.state.projects = [{ ...PROJECT, chief: "Robin" }];
  await w.settle();
  expect(w.badge()).toBe(0);
  expect(core.items.size).toBe(1);
});

it("a dismissed mention leaves the unread count and its project's blue mark", async () => {
  read("sent|s1");
  handles.own = ["ana"];
  chat.threads.set("p", [SENT, { type: "sent", id: "m1", at: Date.now(), text: "@ana can you check the copy?", to: "p", label: "AD", author: { id: "m0", name: "Priya Nair", role: "guest" } }]);
  const w = await open();
  const { inboxUnreadCount, mentionCounts } = await import("./inboxView");
  expect([inboxUnreadCount(), mentionCounts().get("p")]).toEqual([1, 1]);
  dismissButtons()[0].click();
  await w.settle();
  expect([inboxUnreadCount(), mentionCounts().get("p")]).toEqual([0, undefined]);
});
