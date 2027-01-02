// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), showNotice: vi.fn(), state: { projects: [{ id: "p", name: "Chef" }] } }));
vi.mock("../app", () => app);
const update = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./versionLabel", () => ({ checkAndSay: update }));
let changed: () => void;
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (_: string, f: () => void) => { changed = f; }) }));

let asks: object[];
const ask = (id: string, wanted: object) => ({ id, project: "p", ...wanted });
beforeEach(async () => {
  vi.resetModules();
  document.body.replaceChildren();
  asks = [];
  app.showNotice.mockClear();
  update.mockClear();
  app.call.mockReset().mockImplementation(async (cmd: string, a?: { id: string }) => {
    if (cmd === "repair_asks") return asks;
    if (cmd === "repair_answer") {
      const before = asks.length;
      asks = asks.filter((x) => (x as { id: string }).id !== a!.id);
      return asks.length < before;
    }
  });
  (await import("./repairDialog")).watchRepairs();
});
const dialogs = () => [...document.querySelectorAll<HTMLDialogElement>("dialog.repair-ask")];
const shown = async () => { await vi.waitFor(() => expect(dialogs()).toHaveLength(1)); return dialogs()[0]!; };
const press = (which: "yes" | "cancel") => dialogs()[0]!.querySelector<HTMLButtonElement>(`.repair-ask-${which}`)!.click();
const answers = () => app.call.mock.calls.filter(([c]) => c === "repair_answer").map(([, a]) => a);

it.each([
  [{ kind: "start" }, "Start Chef's agents again?", "Start agents"],
  [{ kind: "permissions" }, "Make Chef's agent folder private again?", "Make it private"],
])("asks before a change (%o), with No in focus, and sends the answer", async (wanted, title, yes) => {
  for (const which of ["cancel", "yes"] as const) {
    app.call.mockClear();
    asks = [ask(which, wanted)];
    changed();
    const dialog = await shown();
    expect(dialog.querySelector("h2")!.textContent).toBe(title);
    expect(dialog.querySelector(".repair-ask-yes")!.textContent).toBe(yes);
    expect(document.activeElement).toBe(dialog.querySelector(".repair-ask-cancel"));
    expect(answers(), "nothing until a press").toEqual([]);
    press(which);
    expect(answers()).toEqual([{ id: which, yes: which === "yes" }]);
    await vi.waitFor(() => expect(dialogs()).toHaveLength(0));
  }
});

it.each([["sign_in", "sign_in"], ["install_claude", "claude"]])("%s runs Yoke's own step once it is pressed, and not on Cancel", async (button, step) => {
  asks = [ask("a", { kind: "button", button })];
  changed();
  await shown();
  press("cancel");
  await vi.waitFor(() => expect(answers()).toEqual([{ id: "a", yes: false }]));
  asks = [ask("b", { kind: "button", button })];
  changed();
  await shown();
  const steps = () => app.call.mock.calls.filter(([c]) => c === "setup_install");
  expect(steps()).toEqual([]);
  press("yes");
  await vi.waitFor(() => expect(steps()).toEqual([["setup_install", { step }]]));
});

it.each(["sign_in", "install_claude", "update_yoke"])("%s runs nothing when its question no longer waits, or the answer doesn't arrive", async (button) => {
  const plain = app.call.getMockImplementation()!;
  for (const refused of [async () => false, async () => { throw { message: "gone" }; }, async () => undefined]) {
    app.call.mockClear();
    app.call.mockImplementation((cmd: string, a?: { id: string }) => {
      if (cmd !== "repair_answer") return plain(cmd, a);
      asks = [];
      return refused();
    });
    asks = [ask("old", { kind: "button", button })];
    changed();
    await shown();
    const looked = () => app.call.mock.calls.filter(([c]) => c === "repair_asks").length;
    const before = looked();
    press("yes");
    await vi.waitFor(() => expect(looked(), "the answer was handled").toBeGreaterThan(before));
    await new Promise((r) => setTimeout(r));
    expect(app.call.mock.calls.filter(([c]) => c === "setup_install")).toEqual([]);
    expect(update).not.toHaveBeenCalled();
    expect(app.showNotice).not.toHaveBeenCalled();
    expect(dialogs()).toHaveLength(0);
  }
});

it("says an install is under way and when it ends, and drops a second ask for it", async () => {
  let installed = () => {};
  const plain = app.call.getMockImplementation()!;
  app.call.mockImplementation((cmd: string, a?: { id: string }) =>
    cmd === "setup_install" ? new Promise<void>((ok) => { installed = ok; }) : plain(cmd, a));
  asks = [ask("a", { kind: "button", button: "install_claude" })];
  changed();
  await shown();
  press("yes");
  await vi.waitFor(() => expect(app.showNotice).toHaveBeenLastCalledWith("Installing Claude Code…"));
  asks = [ask("b", { kind: "button", button: "install_claude" }), ask("c", { kind: "start" })];
  changed();
  await vi.waitFor(() => expect(dialogs()[0]?.querySelector("h2")?.textContent).toContain("Start"));
  press("cancel");
  await vi.waitFor(() => expect(answers()).toContainEqual({ id: "c", yes: false }));
  expect(dialogs()).toHaveLength(0);
  installed();
  await vi.waitFor(() => expect(answers()).toContainEqual({ id: "b", yes: false }));
  expect(app.showNotice).toHaveBeenLastCalledWith("Claude Code is installed.");
  expect(dialogs()).toHaveLength(0);
  asks = [ask("d", { kind: "button", button: "install_claude" })];
  changed();
  await shown();
});

it("checks for an update, and says what went wrong with a button", async () => {
  update.mockRejectedValueOnce({ message: "no network" });
  asks = [ask("a", { kind: "button", button: "update_yoke" })];
  changed();
  await shown();
  press("yes");
  await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledWith("That didn't work: no network"));
});

it("shows one at a time, then the next", async () => {
  asks = [ask("a", { kind: "start" }), ask("b", { kind: "permissions" })];
  changed();
  changed();
  await shown();
  press("cancel");
  await vi.waitFor(() => expect(dialogs()[0]?.querySelector("h2")?.textContent).toContain("private"));
  expect(answers()).toEqual([{ id: "a", yes: false }]);
});

it("takes the question away once it no longer waits", async () => {
  asks = [ask("a", { kind: "start" })];
  changed();
  await shown();
  asks = [];
  changed();
  await vi.waitFor(() => expect(dialogs()).toHaveLength(0));
  expect(answers().filter((a) => a.yes)).toEqual([]);
});
