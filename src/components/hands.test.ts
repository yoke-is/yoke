// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ state: { role: "host", mode: { kind: "inbox" }, projects: [{ id: "p", name: "Project" }] }, call: vi.fn(), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn() }));
vi.mock("../app", () => app);
const live = vi.hoisted(() => ({ open: new Map(), closed: new Map(), sending: new Map(), note: new Map() }));
const tellAboutTask = vi.hoisted(() => vi.fn());
vi.mock("../attention", async (original) => ({ ...(await original<object>()), tellAboutTask }));
vi.mock("../agentPrompts", () => ({ prompts: live, realPrompts: (id: string) => ((live.open.get(id) ?? []) as { optional?: boolean }[]).filter((x) => !x.optional), listsPrompts: (id: string) => ((live.open.get(id) ?? []) as { optional?: boolean }[]).some((x) => !x.optional) || live.closed.has(id) }));
vi.mock("./promptCard", () => ({ promptCards: (_p: unknown, beforeOpen?: () => void) => [Object.assign(document.createElement("button"), { textContent: "Approve once", onclick: beforeOpen })] }));
const marks = vi.hoisted(() => new Map<string, Map<string, { epic: boolean }>>());
vi.mock("../chat", () => ({ chat: { beadIds: new Map(), beadMarks: marks } }));
vi.mock("./beadChip", () => ({ beadChip: vi.fn() }));
const arrival = vi.hoisted(() => ({ leaveInboxFor: vi.fn() }));
vi.mock("./inboxArrival", () => arrival);
vi.mock("./markdownView", () => ({ markdown: (text: string) => [document.createTextNode(text)] }));
vi.mock("../stopSignal", () => ({ connectionsRunning: () => true }));
const item = { id: "one", project: "p", source: "reply", need: { title: "Finish sign-in", steps: ["Open Accounts.", "Finish browser sign-in."] }, done: false, active: true };
const snap = (items: (typeof item & { settled?: string; task?: string })[] = [{ ...item }]) => ({ items });
beforeEach(() => { vi.resetModules(); app.call.mockReset(); app.render.mockReset(); app.select.mockReset(); app.setMode.mockReset(); app.setView.mockReset(); tellAboutTask.mockReset(); app.state.role = "host"; live.open.clear(); live.closed.clear(); live.sending.clear(); live.note.clear(); document.body.replaceChildren(); });
const draw = (hands: typeof import("./hands")) => {
  const s = hands.handsSection();
  document.body.replaceChildren(...(s ? [s] : []));
};

it("lists each human-only item with its steps in the Inbox, and Dismiss takes it off the list and the count", async () => {
  const hands = await import("./hands");
  app.call.mockImplementation(async (cmd, args) => (cmd === "inbox_dismiss" ? args.items.map((i: object) => ({ ...i, at: 1 })) : snap()));
  await hands.refreshHands(true); draw(hands);
  expect(document.querySelector("section")!.getAttribute("aria-label")).toBe("Only you can do");
  // It starts open; its heading closes it, the count still there, and opens it again.
  const toggle = document.querySelector<HTMLButtonElement>("section > h2 > .needs-toggle")!;
  const shown = () => [document.querySelector("section")!.classList.contains("collapsed"), toggle.getAttribute("aria-expanded"), toggle.textContent];
  expect(shown()).toEqual([false, "true", "Only you can do 1"]);
  toggle.click();
  expect(shown()).toEqual([true, "false", "Only you can do 1"]);
  toggle.click();
  expect(document.querySelector("section")!.classList.contains("collapsed")).toBe(false);
  expect(document.body.textContent).toContain("Finish browser sign-in.");
  expect(hands.handsCount()).toBe(1);
  expect(hands.handsIn("p", () => null)).toHaveLength(1);
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("[data-hands-id] button")];
  expect(buttons.map((b) => b.textContent)).toEqual(["Dismiss"]);
  buttons[0].click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("inbox_dismiss", { items: [expect.objectContaining({ key: "hands|p|one" })], dismissed: true }));
  await vi.waitFor(() => { draw(hands); expect(document.querySelector("[data-hands-id]")).toBeNull(); });
  // The person's own panel in the project lists the same items.
  expect([hands.handsCount(), hands.handsIn("p", () => null)]).toEqual([0, []]);
  expect(app.call).not.toHaveBeenCalledWith("hands_set_done", expect.anything());
});
it("a reply's item and the item of the task it names go together: they ask the same thing", async () => {
  const hands = await import("./hands");
  const twins = [{ ...item, task: "7gx9l" }, { ...item, id: "two", source: "task/p/yoke-7gx9l" }, { ...item, id: "three", source: "task/p/yoke-other" }];
  app.call.mockImplementation(async (cmd, args) => (cmd === "inbox_dismiss" ? args.items.map((i: object) => ({ ...i, at: 1 })) : snap(structuredClone(twins))));
  await hands.refreshHands(true); draw(hands);
  document.querySelector<HTMLButtonElement>("[data-hands-id=one] button")!.click();
  draw(hands);
  expect([...document.querySelectorAll<HTMLElement>("[data-hands-id]")].map((x) => x.dataset.handsId)).toEqual(["three"]);
});
it("says why Yoke took an item off the list, and lists it again once it is put back", async () => {
  const hands = await import("./hands");
  let snapshot = snap([{ ...item, done: true, settled: "You answered it in the chat (msg-01YES)." }]);
  app.call.mockImplementation(async (cmd, args) => {
    if (cmd === "hands_set_done") snapshot = snap([{ ...item, done: args.done }]);
    return structuredClone(snapshot);
  });
  await hands.refreshHands(true); draw(hands);
  expect(document.querySelector("section")).toBeNull();
  expect(hands.handsCount()).toBe(0);
  const [off] = hands.handledItems();
  expect([off.title, off.where, off.why]).toEqual(["Finish sign-in", "Project", "Yoke took this off: You answered it in the chat (msg-01YES)."]);
  await off.release!();
  expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: false });
  draw(hands);
  expect(document.querySelector("[data-hands-id=one]")).not.toBeNull();
  expect([hands.handsCount(), hands.handledItems()]).toEqual([1, []]);
});
it("does not let an older refresh overwrite a item just put back", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([{ ...item, done: true }]));
  await hands.refreshHands(true); await Promise.resolve(); draw(hands);
  let release!: (value: unknown) => void;
  app.call.mockImplementation((cmd) => cmd === "hands_list" ? new Promise(resolve => { release = resolve; }) : Promise.resolve(snap()));
  const refresh = hands.refreshHands(true);
  const back = hands.handledItems()[0].release!();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: false }));
  await Promise.resolve(); release(snap([{ ...item, done: true }])); await refresh;
  draw(hands);
  await back;
  expect(hands.handledItems()).toEqual([]);
  expect(document.querySelector("[data-hands-id=one]")).not.toBeNull();
});
it("keeps guest sessions out of the host checklist", async () => {
  app.state.role = "guest";
  const hands = await import("./hands"); await hands.refreshHands(true);
  expect([hands.handsSection(), hands.handsCount()]).toEqual([null, 0]); expect(app.call).not.toHaveBeenCalled();
});
it("routes a reviewed task warning through host attention", async () => {
  const hands = await import("./hands");
  const warning = { project: "p", title: "Finish sign-in", body: "Needs you soon. It's on the Board." };
  app.call.mockImplementation(async (cmd) => ({ ...snap([]), ...(cmd === "hands_refresh" ? { warnings: [warning] } : {}) }));
  await hands.refreshHands(true);
  await vi.waitFor(() => expect(tellAboutTask).toHaveBeenCalledWith("p", warning.title, warning.body));
});
it("lists agents' live on-screen choices in the same section and counts them", async () => {
  live.open.set("p", [{ id: "prompt", question: "Proceed?" }]);
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([]));
  await hands.refreshHands(true); draw(hands);
  expect(hands.handsCount()).toBe(1);
  expect(document.querySelector("h2")!.textContent).toBe("Only you can do 1");
  expect(document.body.textContent).toContain("Approve once");
  expect(document.body.textContent).not.toContain("Nothing only you can do right now.");
});
it("leaves an agent's optional tip out: nothing waits on it", async () => {
  live.open.set("p", [{ id: "offer", optional: true }]);
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([]));
  await hands.refreshHands(true);
  expect([hands.handsCount(), hands.handsSection()]).toEqual([0, null]);
});
it("keeps an agent's live choice under a priority filter: only the project filter hides it", async () => {
  live.open.set("p", [{ id: "prompt", question: "Proceed?" }]);
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([]));
  await hands.refreshHands(true);
  expect(hands.handsSection(() => false, () => null, () => true)?.textContent).toContain("Approve once");
  expect(hands.handsSection(() => false, () => null, (p) => p !== "p")).toBeNull();
});
it("leaves its section out of the Inbox when nothing needs the person", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([]));
  await hands.refreshHands(true);
  expect([hands.handsCount(), hands.handsSection()]).toEqual([0, null]);
});
it("marks an item from a task as a task, from an epic as an epic, and any other, and a live choice, as chat", async () => {
  marks.set("p", new Map([["e-1", { epic: true }]]));
  live.open.set("p", [{ id: "prompt", question: "Proceed?" }]);
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([{ ...item }, { ...item, id: "two", source: "task/p/t-1" }, { ...item, id: "three", source: "task/p/e-1" }]));
  await hands.refreshHands(true); draw(hands);
  expect([...document.querySelectorAll("h3 .inbox-kind")].map((k) => k.getAttribute("aria-label"))).toEqual(["Chat", "Task", "Epic", "Chat"]);
  marks.clear();
});
it("leaves the Inbox for the prompt's project chat before its live view", async () => {
  live.open.set("p", [{ id: "cut-off", question: "Proceed?" }]);
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([]));
  await hands.refreshHands(true); draw(hands);
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Approve once")!.click();
  expect([app.setMode.mock.lastCall?.[0], app.select.mock.lastCall?.[0], app.setView.mock.lastCall?.[0]]).toEqual([{ kind: "view" }, "p", "chat"]);
});
it("notes the project an item's task or an agent's live choice opens, while the Inbox is still the page", async () => {
  const { beadChip } = await import("./beadChip");
  const hands = await import("./hands");
  live.open.set("p", [{ id: "cut-off", question: "Proceed?" }]);
  app.call.mockResolvedValue(snap([{ ...item, source: "task/p/t-1" }]));
  await hands.refreshHands(true); draw(hands);
  const task = () => vi.mocked(beadChip).mock.lastCall![2]!.beforeOpen!();
  const choice = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Approve once")!.click();
  for (const open of [task, choice]) {
    arrival.leaveInboxFor.mockReset(); app.setMode.mockReset();
    open();
    expect(arrival.leaveInboxFor.mock.calls).toEqual([["p"]]);
    expect(arrival.leaveInboxFor.mock.invocationCallOrder[0]).toBeLessThan(app.setMode.mock.invocationCallOrder[0]);
  }
});
it("rejects a stale read started while an item is being put back", async () => {
  const hands = await import("./hands");
  const before = snap([{ ...item, done: true }]);
  app.call.mockResolvedValue(structuredClone(before));
  await hands.refreshHands(true); await Promise.resolve(); await Promise.resolve();
  draw(hands);
  let finishSave!: (value: unknown) => void, finishRead!: (value: unknown) => void;
  app.call.mockImplementation(cmd => {
    if (cmd === "hands_set_done") return new Promise(resolve => { finishSave = resolve; });
    if (cmd === "hands_list") return new Promise(resolve => { finishRead = resolve; });
    return Promise.resolve(structuredClone(before));
  });
  const back = hands.handledItems()[0].release!();
  const refreshing = hands.refreshHands(true);
  finishSave(snap());
  await Promise.resolve(); await Promise.resolve();
  finishRead(structuredClone(before)); await refreshing;
  draw(hands);
  await back;
  expect(hands.handledItems()).toEqual([]);
  expect(document.querySelector("[data-hands-id=one]")).not.toBeNull();
});
it("ignores a failure from a read that a newer change has superseded", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([{ ...item, done: true }]));
  await hands.refreshHands(true); await Promise.resolve();
  draw(hands);
  let fail!: (e: unknown) => void;
  app.call.mockImplementation((cmd) => cmd === "hands_list" ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve(snap()));
  const refresh = hands.refreshHands(true);
  const back = hands.handledItems()[0].release!();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: false }));
  await Promise.resolve(); fail(new Error("offline")); await refresh;
  draw(hands);
  expect(document.body.textContent).not.toContain("couldn't be fully checked");
  await back;
});
it("says how long a task closed on the Board takes to leave the list, only when a task is on it", async () => {
  const hands = await import("./hands");
  const delay = "A task you close on the Board, or take the needs-you label off, usually leaves this list within about 2 minutes.";
  let items = [{ ...item }];
  app.call.mockImplementation(async () => snap(structuredClone(items)));
  await hands.refreshHands(true);
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_refresh"));
  draw(hands);
  expect(document.body.textContent).toContain("Finish browser sign-in.");
  expect(document.body.textContent).not.toContain(delay);
  items = [{ ...item, source: "task/p/yoke-human" }];
  await vi.waitFor(async () => {
    await hands.refreshHands(true);
    draw(hands);
    expect(document.body.textContent).toContain(delay);
  });
});

it("names the tasks that an active item stands for, per project, those off the list too", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([{ ...item, source: "task/p/yoke-human" }, { ...item, id: "two", source: "task/p/yoke-done", done: true }, { ...item, id: "old", source: "task/p/yoke-old", active: false }, { ...item, id: "three", project: "q", source: "task/q/yoke-other" }]));
  await hands.refreshHands(true);
  // The task of an item off the list stays out of the Needs you rows; a superseded item's doesn't.
  expect([[...hands.handsTaskIds("p")].sort(), [...hands.handsTaskIds("q")]]).toEqual([["yoke-done", "yoke-human"], ["yoke-other"]]);
});
it("gives each item its task's priority, lists P0 first, and keeps only what the Inbox filter keeps", async () => {
  const hands = await import("./hands");
  const task = (id: string, t: string, done = false) => ({ ...item, id, source: `task/p/${t}`, need: { title: id, steps: [] }, done });
  app.call.mockResolvedValue(snap([task("low", "t-3"), task("none", "x"), { ...item, id: "plain", need: { title: "plain", steps: [] } }, task("urgent", "t-0"), task("handled", "t-00", true)]));
  await hands.refreshHands(true);
  const pri: Record<string, number> = { "t-3": 3, "t-0": 0, "t-00": 0 };
  const priority = (_p: string, t: string | null) => (t ? pri[t] ?? null : null);
  const titles = () => [...document.querySelectorAll("[data-hands-id] h3")].map((h) => h.textContent);
  document.body.replaceChildren(hands.handsSection(() => true, priority)!);
  expect(titles()).toEqual(["P0 urgent", "P– none", "P– plain", "P3 low"]);
  document.body.replaceChildren(hands.handsSection((_p, t) => priority("p", t) === 0, priority)!);
  expect(titles()).toEqual(["P0 urgent"]);
  // The count is what the filter shows; with nothing shown, the section is left out, as when empty.
  expect(document.querySelector(".inbox-count")!.textContent).toBe("1");
  expect(hands.handsSection(() => false, priority)).toBeNull();
});

it("keeps a checklist error in sight while the section is closed, where no count stands for it", async () => {
  (await import("./needsDisclosure")).resetNeedsDisclosures();
  const hands = await import("./hands");
  app.call.mockImplementation(async () => { throw new Error("offline"); });
  await hands.refreshHands(true); draw(hands);
  const section = document.querySelector("section")!;
  section.querySelector<HTMLButtonElement>(".needs-toggle")!.click();
  expect(section.classList.contains("collapsed")).toBe(true);
  expect(section.querySelector(":scope > .notice.needs-keep")?.textContent).toBe("Your checklist couldn't be fully checked. Try again shortly.");
});

it("keeps a project's place in the Inbox when its only question closes, and leaves it out of the count", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue({ items: [] });
  app.state.projects.push({ id: "q", name: "Other" });
  try {
    live.closed.set("p", [{ id: "gone", question: "Proceed?" }]);
    live.open.set("q", [{ id: "prompt", question: "Proceed?" }]);
    await hands.refreshHands(true); draw(hands);
    expect([...document.querySelectorAll(".hands-live h3")].map((x) => x.textContent)).toEqual(["Project", "Other"]);
    expect(document.querySelector(".inbox-count")!.textContent).toBe("1");
    expect(hands.handsIn("p", () => null)).toHaveLength(1);
    live.closed.clear(); live.open.clear(); draw(hands);
    expect(document.querySelector(".hands-live")).toBeNull();
    expect(hands.handsIn("p", () => null)).toHaveLength(0);
  } finally {
    app.state.projects.pop();
  }
});
