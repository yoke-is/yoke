// @vitest-environment happy-dom
import fallback from "../../test-fixtures/hands-review-fallback.json";
import { beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ state: { role: "host", mode: { kind: "inbox" }, projects: [{ id: "p", name: "Project" }] }, call: vi.fn(), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), inboxShown: () => app.state.mode.kind === "inbox" }));
vi.mock("../app", () => app);
const tasks = vi.hoisted(() => ({ openInboxTask: vi.fn(), openProjectTask: vi.fn(), opensInboxTask: (el: HTMLElement) => el }));
vi.mock("./chatTaskPanel", () => tasks);
const live = vi.hoisted(() => ({ open: new Map(), closed: new Map(), sending: new Map(), note: new Map() }));
const tellAboutTask = vi.hoisted(() => vi.fn());
vi.mock("../attention", () => ({ tellAboutTask }));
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
const snap = (items: (typeof item & { settled?: string; todo?: string })[] = [{ ...item }]) => ({ items });
beforeEach(() => { vi.resetModules(); tasks.openInboxTask.mockReset(); app.call.mockReset(); app.render.mockReset(); app.select.mockReset(); app.setMode.mockReset(); app.setView.mockReset(); tellAboutTask.mockReset(); app.state.role = "host"; live.open.clear(); live.closed.clear(); live.sending.clear(); live.note.clear(); document.body.replaceChildren(); });
const draw = (hands: typeof import("./hands")) => {
  const s = hands.handsSection();
  document.body.replaceChildren(...(s ? [s] : []));
};

it("lists each human-only item with its steps in the Inbox, and saves Mark handled with Undo", async () => {
  const hands = await import("./hands");
  let snapshot = snap();
  app.call.mockImplementation(async (cmd, args) => {
    if (cmd === "hands_set_done") snapshot = snap([{ ...item, done: args.done }]);
    return structuredClone(snapshot);
  });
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
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: true }));
  await Promise.resolve(); draw(hands);
  expect(document.querySelector("[data-hands-id] button")!.textContent).toBe("Undo");
  // A handled item stays listed for Undo, but no longer counts.
  expect(hands.handsCount()).toBe(0);
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: false }));
});
it("says why Yoke marked an item handled, and drops that once Undo puts it back", async () => {
  const hands = await import("./hands");
  let snapshot = snap([{ ...item, done: true, settled: "You answered it in the chat (msg-01YES)." }]);
  app.call.mockImplementation(async (cmd, args) => {
    if (cmd === "hands_set_done") snapshot = snap([{ ...item, done: args.done }]);
    return structuredClone(snapshot);
  });
  await hands.refreshHands(true); draw(hands);
  expect(document.querySelector(".hands-settled")!.textContent).toBe("Yoke marked this handled: You answered it in the chat (msg-01YES).");
  expect(hands.handsCount()).toBe(0);
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: false }));
  await Promise.resolve(); draw(hands);
  expect(document.querySelector(".hands-settled")).toBeNull();
  expect(hands.handsCount()).toBe(1);
});
it("says in one line what is left to do, until the item is handled", async () => {
  const hands = await import("./hands");
  let snapshot = snap([{ ...item, todo: "Sign in to the registrar." }]);
  app.call.mockImplementation(async () => structuredClone(snapshot));
  await hands.refreshHands(true); draw(hands);
  expect(document.querySelector(".hands-todo")!.textContent).toBe("What to do: Sign in to the registrar.");
  snapshot = snap([{ ...item, done: true, todo: "Sign in to the registrar." }]);
  await hands.refreshHands(true); draw(hands);
  expect(document.querySelector(".hands-todo")).toBeNull();
});
it("does not let an older refresh overwrite a completed choice", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap());
  await hands.refreshHands(true); await Promise.resolve(); draw(hands);
  let release!: (value: unknown) => void;
  app.call.mockImplementation((cmd) => cmd === "hands_list" ? new Promise(resolve => { release = resolve; }) : Promise.resolve(snap([{ ...item, done: true }])));
  const refresh = hands.refreshHands(true);
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: true }));
  await Promise.resolve(); release(snap()); await refresh;
  draw(hands);
  expect(document.querySelector("[data-hands-id] button")!.textContent).toBe("Undo");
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
  live.open.set("p", [{ id: "prompt" }]);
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
  live.open.set("p", [{ id: "prompt" }]);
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
  live.open.set("p", [{ id: "prompt" }]);
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([{ ...item }, { ...item, id: "two", source: "task/p/t-1" }, { ...item, id: "three", source: "task/p/e-1" }]));
  await hands.refreshHands(true); draw(hands);
  expect([...document.querySelectorAll("h3 .inbox-kind")].map((k) => k.getAttribute("aria-label"))).toEqual(["Chat", "Task", "Epic", "Chat"]);
  marks.clear();
});
it("leaves the Inbox for the prompt's project chat before its live view", async () => {
  live.open.set("p", [{ id: "cut-off" }]);
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([]));
  await hands.refreshHands(true); draw(hands);
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Approve once")!.click();
  expect([app.setMode.mock.lastCall?.[0], app.select.mock.lastCall?.[0], app.setView.mock.lastCall?.[0]]).toEqual([{ kind: "view" }, "p", "chat"]);
});
it("notes the project an agent's live choice opens, while the Inbox is still the page", async () => {
  const hands = await import("./hands");
  live.open.set("p", [{ id: "cut-off" }]);
  app.call.mockResolvedValue(snap([]));
  await hands.refreshHands(true); draw(hands);
  const choice = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Approve once")!.click();
  arrival.leaveInboxFor.mockReset(); app.setMode.mockReset();
  choice();
  expect(arrival.leaveInboxFor.mock.calls).toEqual([["p"]]);
  expect(arrival.leaveInboxFor.mock.invocationCallOrder[0]).toBeLessThan(app.setMode.mock.invocationCallOrder[0]);
});
it("an item that stands for a task opens it over the Inbox from its title and its pill; Mark handled keeps the focus", async () => {
  const { beadChip } = await import("./beadChip");
  const hands = await import("./hands");
  const listed = { ...item, project: "q", source: "task/q/t-1" };
  app.call.mockImplementation(async (cmd, args) => snap([{ ...listed, done: cmd === "hands_set_done" && args.done }]));
  await hands.refreshHands(true); draw(hands);
  document.querySelector<HTMLButtonElement>("[data-hands-id] h3 button")!.click();
  expect(tasks.openInboxTask).toHaveBeenCalledExactlyOnceWith("q", "t-1", expect.any(HTMLButtonElement));
  expect(vi.mocked(beadChip).mock.lastCall).toEqual(["t-1", "q", { inInbox: true }]);
  // The Inbox stays the page.
  expect([app.setMode.mock.calls, app.select.mock.calls, app.setView.mock.calls]).toEqual([[], [], []]);
  app.render.mockImplementation(() => draw(hands));
  document.querySelector<HTMLButtonElement>("[data-hands-id] > button")!.click();
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Undo"));
});
it("an item from the chat has no task to open: its title is plain words", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap());
  await hands.refreshHands(true); draw(hands);
  expect(document.querySelector("[data-hands-id] h3 button")).toBeNull();
});
it("rejects a stale read started while completion is being saved", async () => {
  const hands = await import("./hands");
  const before = snap();
  app.call.mockResolvedValue(structuredClone(before));
  await hands.refreshHands(true); await Promise.resolve(); await Promise.resolve();
  draw(hands);
  let finishSave!: (value: unknown) => void, finishRead!: (value: unknown) => void;
  app.call.mockImplementation(cmd => {
    if (cmd === "hands_set_done") return new Promise(resolve => { finishSave = resolve; });
    if (cmd === "hands_list") return new Promise(resolve => { finishRead = resolve; });
    return Promise.resolve(structuredClone(before));
  });
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  const refreshing = hands.refreshHands(true);
  finishSave(snap([{ ...item, done: true }]));
  await Promise.resolve(); await Promise.resolve();
  finishRead(structuredClone(before)); await refreshing;
  draw(hands);
  expect(document.querySelector("[data-hands-id] button")!.textContent).toBe("Undo");
});
it("ignores a failure from a read that a newer change has superseded", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap());
  await hands.refreshHands(true); await Promise.resolve();
  draw(hands);
  let fail!: (e: unknown) => void;
  app.call.mockImplementation((cmd) => cmd === "hands_list" ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve(snap([{ ...item, done: true }])));
  const refresh = hands.refreshHands(true);
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: true }));
  await Promise.resolve(); fail(new Error("offline")); await refresh;
  draw(hands);
  expect(document.body.textContent).not.toContain("couldn't be fully checked");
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

it("names the tasks that an active item stands for, per project, handled ones too", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap([{ ...item, source: "task/p/yoke-human" }, { ...item, id: "two", source: "task/p/yoke-done", done: true }, { ...item, id: "old", source: "task/p/yoke-old", active: false }, { ...item, id: "three", project: "q", source: "task/q/yoke-other" }]));
  await hands.refreshHands(true);
  // A handled item's task stays out of the Needs you rows; a superseded item's doesn't.
  expect([[...hands.handsTaskIds("p")].sort(), [...hands.handsTaskIds("q")]]).toEqual([["yoke-done", "yoke-human"], ["yoke-other"]]);
});
it("gives each item its task's priority, lists P0 first and handled last, and keeps only what the Inbox filter keeps", async () => {
  const hands = await import("./hands");
  const task = (id: string, t: string, done = false) => ({ ...item, id, source: `task/p/${t}`, need: { title: id, steps: [] }, done });
  app.call.mockResolvedValue(snap([task("low", "t-3"), task("none", "x"), { ...item, id: "plain", need: { title: "plain", steps: [] } }, task("urgent", "t-0"), task("handled", "t-00", true)]));
  await hands.refreshHands(true);
  const pri: Record<string, number> = { "t-3": 3, "t-0": 0, "t-00": 0 };
  const priority = (_p: string, t: string | null) => (t ? pri[t] ?? null : null);
  const titles = () => [...document.querySelectorAll("[data-hands-id] h3")].map((h) => h.textContent);
  document.body.replaceChildren(hands.handsSection(() => true, priority)!);
  expect(titles()).toEqual(["P0 urgent", "P– none", "P– plain", "P3 low", "P0 handled"]);
  document.body.replaceChildren(hands.handsSection((_p, t) => priority("p", t) === 0, priority)!);
  expect(titles()).toEqual(["P0 urgent", "P0 handled"]);
  // The count is what the filter shows; with nothing shown, the section is left out, as when empty.
  expect(document.querySelector(".inbox-count")!.textContent).toBe("1");
  expect(hands.handsSection(() => false, priority)).toBeNull();
});

it.each(["hands_list", "hands_refresh"])("leaves a failed automatic %s read out of the Inbox when nothing needs the person", async (failed) => {
  const hands = await import("./hands");
  let finishRefresh!: (value: unknown) => void;
  const refreshing = new Promise(resolve => { finishRefresh = resolve; });
  app.call.mockImplementation(async (cmd) => {
    if (cmd === failed) throw new Error("offline");
    if (failed === "hands_list" && cmd === "hands_refresh") return refreshing;
    return snap([]);
  });
  try {
    await hands.refreshHands(true); await Promise.resolve(); draw(hands);
    expect(hands.handsCount()).toBe(0);
    expect(hands.handsSection()).toBeNull();
    expect(document.querySelector('[role="status"]')).toBeNull();
  } finally { finishRefresh(snap([])); }
});

it("keeps known work visible through a failed automatic read without inventing another action", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(snap());
  await hands.refreshHands(true); await Promise.resolve(); draw(hands);
  app.call.mockRejectedValue(new Error("offline"));
  await hands.refreshHands(true); await Promise.resolve(); draw(hands);
  expect(document.body.textContent).toContain("Finish browser sign-in.");
  expect(hands.handsCount()).toBe(1);
  expect(document.querySelector('[role="status"]')).toBeNull();
});

it("keeps a named human-only task visible while an automatic read is retried", async () => {
  const hands = await import("./hands");
  const { problem } = fallback;
  app.call.mockResolvedValue(fallback);
  await hands.refreshHands(true); await Promise.resolve(); draw(hands);
  expect(document.querySelector('[role="status"]')?.textContent).toBe(problem);
  app.call.mockRejectedValue(new Error("offline"));
  await hands.refreshHands(true); await Promise.resolve(); draw(hands);
  expect(document.querySelector('[role="status"]')?.textContent).toBe(problem);
});

it("keeps a failed Mark handled action in sight while the section is closed", async () => {
  (await import("./needsDisclosure")).resetNeedsDisclosures();
  const hands = await import("./hands");
  app.call.mockImplementation(async (cmd) => {
    if (cmd === "hands_set_done") throw new Error("offline");
    return snap();
  });
  await hands.refreshHands(true); draw(hands);
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: true }));
  await Promise.resolve(); draw(hands);
  const section = document.querySelector("section")!;
  section.querySelector<HTMLButtonElement>(".needs-toggle")!.click();
  expect(section.classList.contains("collapsed")).toBe(true);
  expect(section.querySelector(":scope > .notice.needs-keep")?.textContent).toBe("That change wasn't saved. Try again.");
});

it("keeps a project's place in the Inbox when its only question closes, and leaves it out of the count", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue({ items: [] });
  app.state.projects.push({ id: "q", name: "Other" });
  try {
    live.closed.set("p", [{ id: "gone" }]);
    live.open.set("q", [{ id: "prompt" }]);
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

it("knows the checklist only after a successful read and keeps that knowledge on retry failure", async () => {
  const hands = await import("./hands");
  const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    app.call.mockRejectedValue(new Error("private transport detail"));
    await hands.refreshHands(true); await Promise.resolve();
    expect(hands.handsReadKnown()).toBe(false);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls.flat().join(" ")).not.toContain("private transport detail");
    app.call.mockResolvedValue(snap([]));
    await hands.refreshHands(true); await Promise.resolve();
    expect(hands.handsReadKnown()).toBe(true);
    app.call.mockRejectedValue(new Error("offline"));
    await hands.refreshHands(true); await Promise.resolve();
    expect(hands.handsReadKnown()).toBe(true);
    expect(hands.handsSection()).toBeNull();
  } finally { logged.mockRestore(); }
});

it("keeps a named task action only in its project and the unfiltered Inbox", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue(fallback);
  await hands.refreshHands(true); await Promise.resolve();
  expect(hands.handsProblem("q")).toBe("");
  expect(hands.handsIn("q", () => null)).toEqual([]);
  expect(hands.handsSection(project => project === "q")).toBeNull();
  document.body.replaceChildren(hands.handsSection(project => project === "p")!);
  expect(document.querySelector('[role="status"]')?.textContent).toBe(fallback.problem);
  expect(document.querySelector('.inbox-count')).toBeNull();
  expect(hands.handsProblem("p")).toBe(fallback.problem);
});
