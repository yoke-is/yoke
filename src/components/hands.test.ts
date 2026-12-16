// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ state: { role: "host", mode: { kind: "view" }, projects: [{ id: "p", name: "Project" }] }, call: vi.fn(), render: vi.fn(), select: vi.fn(), setView: vi.fn() }));
vi.mock("../app", () => app);
const live = vi.hoisted(() => ({ open: new Map(), sending: new Map(), note: new Map() }));
const tellAboutTask = vi.hoisted(() => vi.fn());
vi.mock("../attention", () => ({ tellAboutTask }));
vi.mock("../agentPrompts", () => ({ prompts: live }));
vi.mock("./promptCard", () => ({ promptCards: (_p: unknown, beforeOpen?: () => void) => [Object.assign(document.createElement("button"), { textContent: "Approve once", onclick: beforeOpen })] }));
vi.mock("../chat", () => ({ chat: { beadIds: new Map() } }));
vi.mock("./beadChip", () => ({ beadChip: vi.fn() }));
vi.mock("./markdownView", () => ({ markdown: (text: string) => [document.createTextNode(text)] }));
vi.mock("../stopSignal", () => ({ connectionsRunning: () => true }));
const item = { id: "one", project: "p", source: "reply", need: { title: "Finish sign-in", steps: ["Open Accounts.", "Finish browser sign-in."] }, done: false, active: true };
beforeEach(() => { vi.resetModules(); app.call.mockReset(); app.render.mockReset(); tellAboutTask.mockReset(); app.state.role = "host"; live.open.clear(); live.sending.clear(); live.note.clear(); document.body.replaceChildren(); });
it("keeps human-only steps together and saves completion with Undo", async () => {
  const hands = await import("./hands");
  let snapshot = { items: [{ ...item }], last_shown: hands.localDay() };
  app.call.mockImplementation(async (cmd, args) => {
    if (cmd === "hands_set_done") snapshot = { ...snapshot, items: [{ ...item, done: args.done }] };
    return structuredClone(snapshot);
  });
  await hands.refreshHands(true); hands.openHands();
  document.body.replaceChildren(hands.handsOverlay()!);
  expect(document.body.textContent).toContain("Finish browser sign-in.");
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: true }));
  await Promise.resolve(); document.body.replaceChildren(hands.handsOverlay()!);
  expect(document.querySelector("[data-hands-id] button")!.textContent).toBe("Undo");
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: false }));
});
it("does not let an older refresh overwrite a completed choice", async () => {
  const hands = await import("./hands");
  app.call.mockResolvedValue({ items: [{ ...item }], last_shown: hands.localDay() });
  await hands.refreshHands(true); hands.openHands(); await Promise.resolve();
  document.body.replaceChildren(hands.handsOverlay()!);
  let release!: (value: unknown) => void;
  app.call.mockImplementation((cmd) => cmd === "hands_list" ? new Promise(resolve => { release = resolve; }) : Promise.resolve({ items: [{ ...item, done: true }], last_shown: hands.localDay() }));
  const refresh = hands.refreshHands(true);
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("hands_set_done", { id: "one", done: true }));
  await Promise.resolve(); release({ items: [{ ...item }], last_shown: hands.localDay() }); await refresh;
  document.body.replaceChildren(hands.handsOverlay()!);
  expect(document.querySelector("[data-hands-id] button")!.textContent).toBe("Undo");
});
it("keeps guest sessions out of the host checklist", async () => {
  app.state.role = "guest";
  const hands = await import("./hands"); await hands.refreshHands(true);
  expect(hands.handsButton()).toBeNull(); expect(hands.handsOverlay()).toBeNull(); expect(app.call).not.toHaveBeenCalled();
});
it("routes a reviewed task warning through host attention", async () => {
  const hands = await import("./hands");
  const warning = { project: "p", title: "Finish sign-in", body: "Needs you soon. It's on the Board." };
  app.call.mockImplementation(async (cmd) => ({
    items: [], last_shown: hands.localDay(),
    ...(cmd === "hands_refresh" ? { warnings: [warning] } : {}),
  }));
  await hands.refreshHands(true);
  await vi.waitFor(() => expect(tellAboutTask).toHaveBeenCalledWith("p", warning.title, warning.body));
});
it("uses the local calendar day for the daily presentation", async () => {
  const { localDay } = await import("./hands");
  expect(localDay(new Date(2026, 11, 16, 0, 1))).toBe("2026-12-16");
});
it("keeps live guarded choices in the same checklist", async () => {
  live.open.set("p", [{ id: "prompt" }]);
  const hands = await import("./hands");
  app.call.mockResolvedValue({ items: [], last_shown: hands.localDay() });
  await hands.refreshHands(true); hands.openHands();
  document.body.replaceChildren(hands.handsOverlay()!);
  expect(hands.handsButton()!.textContent).toBe("Hands 1");
  expect(document.body.textContent).toContain("Approve once");
  expect(document.body.textContent).not.toContain("No items collected.");
});

it("rejects a stale read started while completion is being saved", async () => {
  const hands = await import("./hands");
  const before = { items: [{ ...item }], last_shown: hands.localDay() };
  app.call.mockResolvedValue(structuredClone(before));
  await hands.refreshHands(true); hands.openHands(); await Promise.resolve(); await Promise.resolve();
  document.body.replaceChildren(hands.handsOverlay()!);
  let finishSave!: (value: unknown) => void, finishRead!: (value: unknown) => void;
  app.call.mockImplementation(cmd => {
    if (cmd === "hands_set_done") return new Promise(resolve => { finishSave = resolve; });
    if (cmd === "hands_list") return new Promise(resolve => { finishRead = resolve; });
    return Promise.resolve(structuredClone(before));
  });
  document.querySelector<HTMLButtonElement>("[data-hands-id] button")!.click();
  const refreshing = hands.refreshHands(true);
  finishSave({ ...before, items: [{ ...item, done: true }] });
  await Promise.resolve(); await Promise.resolve();
  finishRead(structuredClone(before)); await refreshing;
  document.body.replaceChildren(hands.handsOverlay()!);
  expect(document.querySelector("[data-hands-id] button")!.textContent).toBe("Undo");
});

it("closes Hands and routes to the prompt project chat before its live view", async () => {
  app.select.mockReset(); app.setView.mockReset();
  live.open.set("p", [{ id: "cut-off" }]);
  const hands = await import("./hands");
  app.call.mockResolvedValue({ items: [], last_shown: hands.localDay() });
  await hands.refreshHands(true); hands.openHands(); document.body.replaceChildren(hands.handsOverlay()!);
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Approve once")!.click();
  expect(hands.handsOverlay()).toBeNull();
  expect(app.select).toHaveBeenCalledWith("p"); expect(app.setView).toHaveBeenCalledWith("chat");
});
