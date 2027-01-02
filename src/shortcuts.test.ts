// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({
  state: { role: "host", mode: { kind: "view" }, view: "chat", selected: "a" as string | null, relayUp: true, projects: [{ id: "a" }, { id: "b" }, { id: "c" }] },
  setMode: vi.fn(),
  setView: vi.fn(),
  select: vi.fn(),
  render: vi.fn(),
  selectedProject: vi.fn(() => ({ id: "a" })),
  call: vi.fn(),
}));
const events = vi.hoisted(() => ({ listen: vi.fn(async (_event: string, _callback: (e: { payload: string }) => void) => vi.fn()) }));
const dialogs = vi.hoisted(() => ({ openDialog: vi.fn() }));
const stopMod = vi.hoisted(() => ({ stop: { state: { stopped: false } }, stopAll: vi.fn() }));
const confirm = vi.hoisted(() => ({ confirmEmergencyStop: vi.fn() }));
const palette = vi.hoisted(() => ({ closeCommandPalette: vi.fn(), openCommandPalette: vi.fn() }));
const attachments = vi.hoisted(() => ({ screenshot: vi.fn(async () => {}) }));
vi.mock("./components/attachments", () => attachments);
const sketches = vi.hoisted(() => ({ keep: vi.fn() }));
vi.mock("./components/inlineSketch", () => ({ keepInlineSketch: sketches.keep }));
const overlays = vi.hoisted(() => ({ report: false, whatsNew: false, profile: false, account: false, closed: [] as string[] }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => events);
vi.mock("./components/dialogs", () => dialogs);
vi.mock("./stop", () => stopMod);
vi.mock("./components/emergencyStop", () => confirm);
vi.mock("./logic", () => ({ isRemoteAgent: () => false }));
vi.mock("./commandPalette", () => palette);
const nav = vi.hoisted(() => ({ goBack: vi.fn(() => true), goForward: vi.fn(() => true) }));
vi.mock("./nav", () => nav);
// Each overlay closes itself (and leaves the page) when asked, as the real ones do.
const shut = (name: "report" | "whatsNew" | "profile" | "account") => {
  if (!overlays[name]) return false;
  overlays[name] = false;
  overlays.closed.push(name);
  return true;
};
vi.mock("./components/reportProblem", () => ({ escapeReport: () => shut("report") }));
vi.mock("./components/versionLabel", () => ({ escapeWhatsNew: () => shut("whatsNew") }));
vi.mock("./components/accountMenu", () => ({ escapeAccountMenu: () => shut("account") }));
vi.mock("./profile", () => ({ escapeProfile: () => shut("profile") }));
const settingsMod = vi.hoisted(() => ({ focusSettingsSearch: vi.fn(() => true) }));
vi.mock("./settings", () => settingsMod);
const platform = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("./platform", () => platform);
import { installShortcuts, shortcutSheet, withShortcut } from "./shortcuts";
import { installNavGestures, SWIPE_PX } from "./navGestures";
import { oneKeyChoice, setOneKey } from "./oneKey";
import { bindPushToTalk } from "./voice/pushToTalk";

let dispose = () => {};
let now = 0;
beforeEach(() => {
  now += 10_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  Object.assign(app.state, { role: "host", mode: { kind: "view" }, view: "chat", selected: "a", relayUp: true });
});
afterEach(() => {
  dispose();
  vi.clearAllMocks();
  document.body.replaceChildren();
});
const press = (code: string, mods: KeyboardEventInit = {}, target: EventTarget = window) => {
  const key = code.startsWith("Key") ? code.slice(3).toLowerCase() : code;
  const e = new KeyboardEvent("keydown", { code, key, bubbles: true, cancelable: true, ...mods });
  target.dispatchEvent(e);
  return e;
};
const menu = (id: string) => {
  const call = events.listen.mock.calls.find(([name]) => name === "shortcut")!;
  (call[1] as (e: { payload: string }) => void)({ payload: id });
};

it("opens Settings with ⌘, from a focused field that swallows keys", () => {
  dispose = installShortcuts();
  const field = document.createElement("textarea");
  document.body.append(field);
  field.addEventListener("keydown", (e) => e.stopPropagation());
  const e = press("Comma", { metaKey: true }, field);
  expect(e.defaultPrevented).toBe(true);
  expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
});

it("routes the native Settings item and every other menu item to the same actions", () => {
  dispose = installShortcuts();
  (events.listen.mock.calls.find(([n]) => n === "open-settings")![1] as () => void)();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
  menu("board");
  expect(app.setView).toHaveBeenCalledWith("board");
});

it("runs a key and the menu item it also fires only once", () => {
  dispose = installShortcuts();
  press("BracketRight", { metaKey: true, shiftKey: true });
  menu("next-project");
  expect(app.select).toHaveBeenCalledTimes(1);
  expect(app.select).toHaveBeenCalledWith("b");
});

it("steps through projects while ⌘⇧] is held, but opens a panel once while ⌘N is", () => {
  dispose = installShortcuts();
  for (let i = 0; i < 3; i++) press("BracketRight", { metaKey: true, shiftKey: true, repeat: true });
  press("KeyN", { metaKey: true });
  for (let i = 0; i < 3; i++) press("KeyN", { metaKey: true, repeat: true });
  expect(app.select).toHaveBeenCalledTimes(3);
  expect(app.setMode).toHaveBeenCalledTimes(1);
});

it("swallows a held key's repeats only when its first press acted", () => {
  dispose = installShortcuts();
  expect(press("KeyN", { metaKey: true }).defaultPrevented).toBe(true);
  expect(press("KeyN", { metaKey: true, repeat: true }).defaultPrevented).toBe(true);
  app.state.role = "guest";
  expect(press("Comma", { metaKey: true }).defaultPrevented).toBe(false);
  expect(press("Comma", { metaKey: true, repeat: true }).defaultPrevented).toBe(false);
});

it("opens Add project with ⌘N on a Mac that only joined a project", () => {
  dispose = installShortcuts();
  app.state.role = "guest";
  expect(press("KeyN", { metaKey: true }).defaultPrevented).toBe(true);
  expect(app.setMode).toHaveBeenLastCalledWith({ kind: "add" });
});

it("keeps app shortcuts available beside inline Sketch pickers", () => {
  dispose = installShortcuts();
  const host = document.createElement("div"); host.className = "canvas-host";
  host.innerHTML = '<div role="dialog" aria-modal="true"><button>Stroke</button></div>';
  document.body.append(host);
  expect(press("KeyN", { metaKey: true }).defaultPrevented).toBe(true);
  expect(app.setMode).toHaveBeenCalledWith({ kind: "add" });
  expect(press("KeyF").defaultPrevented).toBe(false);
  expect(palette.openCommandPalette).not.toHaveBeenCalled();
});

it("ignores inline Sketch rows for outside Escape and Back, but leaves editor popup keys alone", () => {
  dispose = installShortcuts();
  const host = document.createElement("div"); host.className = "canvas-host";
  host.innerHTML = '<div role="dialog" aria-modal="true"><button>Stroke</button></div>';
  document.body.append(host);
  app.state.mode = { kind: "settings" };
  expect(press("Escape").defaultPrevented).toBe(true);
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
  expect(press("ArrowLeft", { metaKey: true }).defaultPrevented).toBe(true);
  expect(nav.goBack).toHaveBeenCalled();
  app.setMode.mockClear();
  press("Escape", {}, host.querySelector("button")!);
  expect(app.setMode).not.toHaveBeenCalled();
});

it("leaves Back on the collapsed drawing surface to the editor", () => {
  dispose = installShortcuts();
  const host = document.createElement("div"); host.className = "canvas-host";
  host.innerHTML = '<div role="dialog" aria-modal="true"><button>Stroke</button></div><div class="drawing-surface" tabindex="0"></div>';
  document.body.append(host);
  // ⌘[ and ⌘] order the shapes there.
  for (const key of ["ArrowLeft", "BracketLeft", "BracketRight"]) expect(press(key, { metaKey: true }, host.querySelector(".drawing-surface")!).defaultPrevented, key).toBe(false);
  // The app's menu hears those two as well.
  host.querySelector<HTMLElement>(".drawing-surface")!.focus();
  menu("back");
  menu("forward");
  expect(nav.goBack).not.toHaveBeenCalled();
  expect(nav.goForward).not.toHaveBeenCalled();
  host.querySelector<HTMLElement>(".drawing-surface")!.blur();
  menu("forward");
  expect(nav.goForward).toHaveBeenCalledOnce();
  expect(press("ArrowLeft", { metaKey: true }).defaultPrevented).toBe(true);
  expect(nav.goBack).toHaveBeenCalledOnce();
});

it("treats an open native dialog as a modal, and ⌘/ still works over one", () => {
  dispose = installShortcuts();
  const d = document.createElement("dialog");
  d.setAttribute("open", "");
  document.body.append(d);
  press("Digit2", { metaKey: true });
  expect(app.select).not.toHaveBeenCalled();
  press("Slash", { metaKey: true });
  expect(shortcutSheet()).not.toBeNull();
  press("Slash", { metaKey: true });
  expect(shortcutSheet()).toBeNull();
});

it("closes the command palette when ⌘, or ⌘/ opens something over it", () => {
  dispose = installShortcuts();
  const scrim = document.createElement("section");
  scrim.setAttribute("aria-modal", "true");
  document.body.append(scrim);
  press("Comma", { metaKey: true });
  expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
  expect(palette.closeCommandPalette).toHaveBeenCalledTimes(1);
  menu("shortcuts");
  expect(shortcutSheet()).not.toBeNull();
  expect(palette.closeCommandPalette).toHaveBeenCalledTimes(2);
  menu("shortcuts");
  expect(shortcutSheet()).toBeNull();
  expect(palette.closeCommandPalette).toHaveBeenCalledTimes(2);
});

it("leaves the command palette open when ⌘, isn't offered", () => {
  dispose = installShortcuts();
  app.state.role = "guest";
  press("Comma", { metaKey: true });
  menu("board");
  expect(palette.closeCommandPalette).not.toHaveBeenCalled();
});

it("counts two quick presses of the same key as two", () => {
  dispose = installShortcuts();
  press("BracketRight", { metaKey: true, shiftKey: true });
  press("BracketRight", { metaKey: true, shiftKey: true });
  expect(app.select).toHaveBeenCalledTimes(2);
});

it("lets keys through to the page under a modal, except Settings, the stop and the sheet", () => {
  dispose = installShortcuts();
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  document.body.append(modal);
  expect(press("KeyN", { metaKey: true }).defaultPrevented).toBe(false);
  expect(press("Digit2", { metaKey: true }).defaultPrevented).toBe(false);
  expect(app.select).not.toHaveBeenCalled();
  press("Comma", { metaKey: true });
  expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
});

it.each([
  ["Digit3", { metaKey: true }, () => expect(app.select).toHaveBeenCalledWith("c")],
  ["BracketLeft", { metaKey: true, shiftKey: true }, () => expect(app.select).toHaveBeenCalledWith("c")],
  ["KeyN", { metaKey: true }, () => expect(app.setMode).toHaveBeenCalledWith({ kind: "add" })],
  ["KeyM", { metaKey: true, shiftKey: true }, () => expect(app.setView).toHaveBeenCalledWith("memory")],
  ["KeyA", { metaKey: true, shiftKey: true }, () => expect(dialogs.openDialog).toHaveBeenCalledWith("bots", "a")],
  ["KeyI", { metaKey: true, shiftKey: true }, () => expect(dialogs.openDialog).toHaveBeenCalledWith("invite", "a")],
  ["Period", { metaKey: true, shiftKey: true }, () => expect(confirm.confirmEmergencyStop).toHaveBeenCalled()],
] as const)("%s %j does what its control does", (code, mods, check) => {
  dispose = installShortcuts();
  press(code, mods);
  check();
});

it("⌘⇧R presses the visible Speak mute control and leaves the key alone when it is absent", () => {
  dispose = installShortcuts();
  const toggle = Object.assign(document.createElement("button"), { className: "vc-mute" });
  const pressed = vi.fn();
  toggle.addEventListener("click", pressed);
  document.body.append(toggle);
  expect(press("KeyR", { metaKey: true, shiftKey: true }).defaultPrevented).toBe(true);
  expect(pressed).toHaveBeenCalledTimes(1);
  toggle.remove();
  expect(press("KeyR", { metaKey: true, shiftKey: true }).defaultPrevented).toBe(false);
  expect(pressed).toHaveBeenCalledTimes(1);
});

it("does nothing where the control isn't offered, and leaves the key to others", () => {
  dispose = installShortcuts();
  app.state.relayUp = false;
  expect(press("KeyI", { metaKey: true, shiftKey: true }).defaultPrevented).toBe(false);
  app.state.role = "guest";
  press("Comma", { metaKey: true });
  press("KeyD", { metaKey: true, shiftKey: true });
  press("KeyA", { metaKey: true, shiftKey: true });
  expect(dialogs.openDialog).not.toHaveBeenCalled();
  expect(app.setMode).not.toHaveBeenCalled();
  expect(app.setView).not.toHaveBeenCalled();
});

it.each([
  ["settings", "KeyA"],
  ["settings", "KeyI"],
  ["add", "KeyA"],
  ["add", "KeyI"],
] as const)("opens no dialog from %s, which draws none (%s)", (kind, code) => {
  dispose = installShortcuts();
  app.state.mode = { kind };
  press(code, { metaKey: true, shiftKey: true });
  expect(dialogs.openDialog).not.toHaveBeenCalled();
  app.state.mode = { kind: "view" };
  press(code, { metaKey: true, shiftKey: true });
  expect(dialogs.openDialog).toHaveBeenCalledTimes(1);
});

it.each([
  { code: "KeyK", ctrlKey: true },
  { code: "KeyC", metaKey: true },
  { code: "Comma", ctrlKey: true },
  { code: "Comma", metaKey: true, shiftKey: true },
  { code: "Comma", metaKey: true, altKey: true },
  { code: "Comma", metaKey: true, isComposing: true },
  { code: "Period", metaKey: true },
])("leaves %j to others", ({ code, ...mods }) => {
  dispose = installShortcuts();
  expect(press(code, mods).defaultPrevented).toBe(false);
  expect(app.setMode).not.toHaveBeenCalled();
});

it("Escape leaves a full-window panel, but not from a field or under a dialog", () => {
  dispose = installShortcuts();
  app.state.mode = { kind: "settings" };
  const field = document.createElement("input");
  document.body.append(field);
  press("Escape", {}, field);
  expect(app.setMode).not.toHaveBeenCalled();
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  press("Escape");
  expect(app.setMode).not.toHaveBeenCalled();
  dialog.remove();
  press("Escape");
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
});

it("Escape that closes a dialog over a panel leaves the panel open, even when the dialog is gone by the time the window hears it", () => {
  dispose = installShortcuts();
  for (const kind of ["settings", "inbox", "people"] as const) {
    app.state.mode = { kind };
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const button = document.createElement("button");
    dialog.append(button);
    // Closes itself on Escape and redraws, without marking the key handled.
    dialog.addEventListener("keydown", (e) => e.key === "Escape" && dialog.remove());
    document.body.append(dialog);
    press("Escape", {}, button);
    expect(dialog.isConnected, kind).toBe(false);
    expect(app.setMode, kind).not.toHaveBeenCalled();
  }
  // The next Escape, with no dialog up, leaves the panel.
  press("Escape");
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
});

it("Escape closes only the topmost overlay: the report, then What's new, then the account menu, then the full-window panel", () => {
  dispose = installShortcuts();
  app.state.mode = { kind: "settings" };
  Object.assign(overlays, { report: true, whatsNew: true, account: true, closed: [] });
  expect(press("Escape").defaultPrevented).toBe(true);
  expect(overlays.closed).toEqual(["report"]);
  press("Escape");
  expect(overlays.closed).toEqual(["report", "whatsNew"]);
  press("Escape");
  expect(overlays.closed).toEqual(["report", "whatsNew", "account"]);
  expect(app.setMode).not.toHaveBeenCalled();
  press("Escape");
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
});

it("Escape closes Edit profile from its own name field, and leaves the panel behind it open", () => {
  dispose = installShortcuts();
  app.state.mode = { kind: "settings" };
  Object.assign(overlays, { report: false, whatsNew: false, profile: true, account: false, closed: [] });
  const field = document.createElement("input");
  document.body.append(field);
  expect(press("Escape", {}, field).defaultPrevented).toBe(true);
  expect(overlays.closed).toEqual(["profile"]);
  expect(app.setMode).not.toHaveBeenCalled();
});

it("Escape closes the shortcut sheet before an overlay under it, and leaves a native modal to cancel itself", () => {
  dispose = installShortcuts();
  Object.assign(overlays, { report: true, whatsNew: false, closed: [] });
  press("Slash", { metaKey: true });
  press("Escape");
  expect(shortcutSheet()).toBeNull();
  expect(overlays.closed).toEqual([]);
  const dialog = document.createElement("dialog");
  dialog.setAttribute("open", "");
  const confirm = document.createElement("button");
  dialog.append(confirm);
  document.body.append(dialog);
  expect(press("Escape", {}, confirm).defaultPrevented).toBe(false);
  expect(overlays.closed).toEqual([]);
  dialog.remove();
  press("Escape");
  expect(overlays.closed).toEqual(["report"]);
});

it("Escape closes a side panel, but not under a dialog or the shortcut sheet", async () => {
  const { sidePanel } = await import("./components/sidePanel");
  dispose = installShortcuts();
  const onClose = vi.fn();
  document.body.append(sidePanel({ name: "t", label: "Test panel", title: "T", onClose }));
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  press("Escape");
  expect(onClose).not.toHaveBeenCalled();
  dialog.remove();
  press("Slash", { metaKey: true });
  press("Escape");
  expect(onClose).not.toHaveBeenCalled();
  expect(press("Escape").defaultPrevented).toBe(true);
  expect(onClose).toHaveBeenCalledOnce();
});

it("leaves Escape to the Canvas editor while its controls can dismiss the panel", async () => {
  dispose = installShortcuts();
  const { closesOnEscape } = await import("./components/sidePanel");
  const panel = document.createElement("aside");
  panel.className = "canvas-panel";
  const header = document.createElement("button");
  const editor = document.createElement("div");
  editor.className = "canvas-host";
  const tool = document.createElement("button");
  editor.append(tool);
  panel.append(header, editor);
  document.body.append(panel);
  const close = vi.fn();
  closesOnEscape(panel, close);
  expect(press("Escape", {}, tool).defaultPrevented).toBe(false);
  expect(close).not.toHaveBeenCalled();
  expect(press("Escape", {}, header).defaultPrevented).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  const inlineSketch = document.createElement("div");
  inlineSketch.className = "canvas-host inline-sketch-editor";
  document.body.append(inlineSketch);
  expect(press("Escape", {}, inlineSketch).defaultPrevented).toBe(true);
  expect(close).toHaveBeenCalledTimes(2);
});

it("Escape closes a side panel while closed message menus and hidden menus are on the page, but not while a menu is open", async () => {
  const { sidePanel } = await import("./components/sidePanel");
  const { msgMenu } = await import("./components/msgMenu");
  dispose = installShortcuts();
  const onClose = vi.fn();
  const menu = msgMenu(() => "text") as HTMLDetailsElement;
  const hiddenMenu = document.createElement("div");
  hiddenMenu.setAttribute("role", "menu");
  hiddenMenu.hidden = true;
  document.body.append(menu, hiddenMenu, sidePanel({ name: "t", label: "Test panel", title: "T", onClose }));
  menu.open = true;
  press("Escape");
  expect(onClose).not.toHaveBeenCalled();
  menu.open = false;
  expect(press("Escape").defaultPrevented).toBe(true);
  expect(onClose).toHaveBeenCalledOnce();
});

it("Escape closes a side panel while the Update ready prompt shows", async () => {
  const { sidePanel } = await import("./components/sidePanel");
  dispose = installShortcuts();
  const onClose = vi.fn();
  // The non-modal corner prompt versionLabel.ts shows while an update waits; it can stay for hours.
  const prompt = document.createElement("div");
  prompt.className = "update-prompt";
  prompt.setAttribute("role", "dialog");
  prompt.setAttribute("aria-label", "Update ready");
  document.body.append(prompt, sidePanel({ name: "t", label: "Test panel", title: "T", onClose }));
  expect(press("Escape").defaultPrevented).toBe(true);
  expect(onClose).toHaveBeenCalledOnce();
  expect(prompt.isConnected).toBe(true);
});

it("one Escape closes an overlay over a side panel and leaves the panel open", async () => {
  const { sidePanel } = await import("./components/sidePanel");
  dispose = installShortcuts();
  const onClose = vi.fn();
  document.body.append(sidePanel({ name: "t", label: "Test panel", title: "T", onClose }));
  Object.assign(overlays, { report: true, whatsNew: false, closed: [] });
  press("Escape");
  expect(overlays.closed).toEqual(["report"]);
  expect(onClose).not.toHaveBeenCalled();
  press("Escape");
  expect(onClose).toHaveBeenCalledOnce();
});

it("⌘/ opens the sheet and Escape closes it", () => {
  dispose = installShortcuts();
  press("Slash", { metaKey: true });
  expect(shortcutSheet()?.textContent).toContain("⌘⇧B");
  press("Escape");
  expect(shortcutSheet()).toBeNull();
});

it("marks a control with its pill and keys, leaving its text and title alone", () => {
  const b = document.createElement("button");
  b.title = b.textContent = "Board";
  withShortcut(b, "board");
  expect(b.getAttribute("aria-keyshortcuts")).toBe("B Meta+Shift+B");
  expect(b.dataset.shortcut).toBe("B or ⌘⇧B");
  expect([b.title, b.textContent]).toEqual(["Board", "Board"]);
});

it("shows the chat on ⌘⇧C with an open sketch closed and its drawing kept, as the Chat tab does", () => {
  dispose = installShortcuts();
  press("KeyC", { metaKey: true, shiftKey: true });
  expect(app.setView).toHaveBeenCalledWith("chat");
  expect(sketches.keep).toHaveBeenCalledWith("a");
});

const pressedAnywhere = () => (events.listen.mock.calls.find(([n]) => n === "capture-anywhere")![1] as () => void)();

it("takes a screenshot into the message box on screen when ⌘⇧2 is pressed in any app", () => {
  dispose = installShortcuts();
  Object.assign(app.state, { view: "board" });
  pressedAnywhere();
  expect(app.setView).toHaveBeenCalledWith("chat");
  expect(attachments.screenshot).toHaveBeenCalledWith({ id: "a" });
});

it("takes no screenshot from ⌘⇧2 in a guest's window or with no project open", () => {
  dispose = installShortcuts();
  app.state.role = "guest";
  pressedAnywhere();
  app.state.role = "host";
  app.selectedProject.mockReturnValueOnce(undefined as never);
  pressedAnywhere();
  expect(attachments.screenshot).not.toHaveBeenCalled();
});

it("takes no screenshot from ⌘⇧2 on a Mac that hosts while the project it joined is on screen", () => {
  dispose = installShortcuts();
  Object.assign(app.state, { selected: "b", joined: [{ room: "b" }] });
  app.selectedProject.mockReturnValueOnce({ id: "b" });
  pressedAnywhere();
  expect(attachments.screenshot).not.toHaveBeenCalled();
  // Its own project, open beside the joined one, still takes it.
  app.state.selected = "a";
  pressedAnywhere();
  expect(attachments.screenshot).toHaveBeenCalledWith({ id: "a" });
  Object.assign(app.state, { joined: [] });
});

it("takes the screenshot from ⌘⇧2 inside Yoke too, and leaves ⌘2 to the second project", () => {
  dispose = installShortcuts();
  press("Digit2", { metaKey: true, shiftKey: true });
  expect(attachments.screenshot).toHaveBeenCalledTimes(1);
  expect(app.select).not.toHaveBeenCalled();
  press("Digit2", { metaKey: true });
  expect(app.select).toHaveBeenCalledWith("b");
  expect(attachments.screenshot).toHaveBeenCalledTimes(1);
});

it("removes its listeners when disposed", async () => {
  const unlisten = vi.fn();
  events.listen.mockResolvedValue(unlisten);
  dispose = installShortcuts();
  dispose();
  press("Comma", { metaKey: true });
  await Promise.resolve();
  await Promise.resolve();
  expect(unlisten).toHaveBeenCalledTimes(3);
  expect(app.setMode).not.toHaveBeenCalled();
  events.listen.mockReset();
  events.listen.mockImplementation(async () => vi.fn());
});

it("goes back with ⌘←, but leaves it to fields and the terminal, where it moves to the line start", () => {
  dispose = installShortcuts();
  expect(press("ArrowLeft", { metaKey: true }).defaultPrevented).toBe(true);
  expect(nav.goBack).toHaveBeenCalledTimes(1);
  for (const field of [document.createElement("textarea"), document.createElement("input")]) {
    document.body.append(field);
    expect(press("ArrowLeft", { metaKey: true }, field).defaultPrevented).toBe(false);
  }
  const term = document.body.appendChild(document.createElement("div"));
  term.className = "xterm";
  const inner = term.appendChild(document.createElement("div"));
  expect(press("ArrowLeft", { metaKey: true }, inner).defaultPrevented).toBe(false);
  expect(nav.goBack).toHaveBeenCalledTimes(1);
});

it("lets ⌘← through when there's nowhere to go back to", () => {
  dispose = installShortcuts();
  nav.goBack.mockReturnValueOnce(false);
  expect(press("ArrowLeft", { metaKey: true }).defaultPrevented).toBe(false);
});

it("doesn't move the screen behind an open dialog or menu with ⌘←", () => {
  dispose = installShortcuts();
  nav.goBack.mockClear();
  for (const role of ["dialog", "menu"]) {
    const popup = document.body.appendChild(document.createElement("div"));
    popup.setAttribute("role", role);
    expect(press("ArrowLeft", { metaKey: true }).defaultPrevented).toBe(false);
    popup.remove();
  }
  expect(nav.goBack).not.toHaveBeenCalled();
});

it("⌘F goes to Settings' search while Settings is open, from a text box too, and not under a dialog", () => {
  dispose = installShortcuts();
  app.state.mode = { kind: "settings" };
  const d = document.createElement("dialog");
  d.setAttribute("open", "");
  document.body.append(d);
  expect(press("KeyF", { metaKey: true }).defaultPrevented).toBe(false);
  expect(settingsMod.focusSettingsSearch).not.toHaveBeenCalled();
  d.remove();
  now += 1_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  expect(press("KeyF", { metaKey: true }, put("<input>")).defaultPrevented).toBe(true);
  expect(settingsMod.focusSettingsSearch).toHaveBeenCalledOnce();
  expect(palette.openCommandPalette).not.toHaveBeenCalled();
});

it("⌘F opens Find outside Settings, with the one-key letters off too", () => {
  dispose = installShortcuts();
  setOneKey(false);
  try {
    for (const mode of ["view", "inbox", "add"]) {
      app.state.mode = { kind: mode };
      now += 1_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      expect(press("KeyF", { metaKey: true }, put("<button>Build</button>")).defaultPrevented).toBe(true);
    }
  } finally {
    setOneKey(true);
  }
  expect(palette.openCommandPalette).toHaveBeenCalledTimes(3);
  expect(settingsMod.focusSettingsSearch).not.toHaveBeenCalled();
});

it.each(["<input>", "<textarea></textarea>", '<div contenteditable="true"></div>', '<div class="xterm"></div>', '<section role="dialog" aria-modal="true"></section>'])("⌘F opens nothing outside Settings at %s", (html) => {
  dispose = installShortcuts();
  expect(press("KeyF", { metaKey: true }, put(html)).defaultPrevented).toBe(false);
  expect(palette.openCommandPalette).not.toHaveBeenCalled();
});

it("⌘F is left to a sketch only while the keyboard is in it", () => {
  dispose = installShortcuts();
  const sketch = put('<div class="canvas-host"><button>Pencil</button></div>');
  expect(press("KeyF", { metaKey: true }, sketch.querySelector("button")!).defaultPrevented).toBe(false);
  expect(palette.openCommandPalette).not.toHaveBeenCalled();
  // An open search in the sketch hears every key on the window.
  const itsSearch = vi.fn();
  window.addEventListener("keydown", itsSearch, true);
  expect(press("KeyF", { metaKey: true }, document.body).defaultPrevented).toBe(true);
  // Nor in a text box, Find's own included, once or held.
  const box = document.body.appendChild(document.createElement("input"));
  expect(press("KeyF", { metaKey: true }, box).defaultPrevented).toBe(false);
  press("KeyF", { metaKey: true, repeat: true }, box);
  expect(itsSearch).not.toHaveBeenCalled();
  press("KeyF", { metaKey: true }, sketch);
  expect(itsSearch).toHaveBeenCalledOnce();
  window.removeEventListener("keydown", itsSearch, true);
  expect(palette.openCommandPalette).toHaveBeenCalledOnce();
});

it.each([
  ["⌘F in the chat", "KeyF", "<button>Build</button>"],
  ["⌘K in the message box", "KeyK", "<textarea></textarea>"],
  ["⌘K in Find, which closes it", "KeyK", '<section role="dialog" aria-modal="true"><input></section>'],
  ["⌘F in the message box", "KeyF", "<textarea></textarea>"],
  ["⌘F in the message box beside a sketch", "KeyF", '<textarea></textarea><div class="canvas-host"></div>'],
])("%s, with ⌘ held to talk, sends nothing when ⌘ is let go", (_, code, html) => {
  localStorage.setItem("yoke.voice.talkKey", "MetaLeft");
  dispose = installShortcuts();
  const talk = { onHoldStart: vi.fn(), onHoldEnd: vi.fn(), onAbandon: vi.fn() };
  const unbind = bindPushToTalk(window, talk);
  const at = put(html);
  // Find and other dialogs hear ⌘K on the document and stop it there.
  const dialog = (e: Event) => (e as KeyboardEvent).code === "KeyK" && e.stopImmediatePropagation();
  document.addEventListener("keydown", dialog, true);
  press("MetaLeft", { metaKey: true }, at);
  expect(talk.onHoldStart).toHaveBeenCalledOnce();
  press(code, { metaKey: true }, at);
  at.dispatchEvent(new KeyboardEvent("keyup", { code: "MetaLeft", key: "Meta", bubbles: true }));
  document.removeEventListener("keydown", dialog, true);
  unbind();
  localStorage.removeItem("yoke.voice.talkKey");
  expect(talk.onAbandon).toHaveBeenCalledOnce();
  expect(talk.onHoldEnd).not.toHaveBeenCalled();
});

const put = (html: string) => {
  document.body.innerHTML = html;
  return document.body.firstElementChild as HTMLElement;
};

it("finds with F, and opens Chat with C and the Board with B, from the page or a button", () => {
  dispose = installShortcuts();
  expect(press("KeyF").defaultPrevented).toBe(true);
  expect(palette.openCommandPalette).toHaveBeenCalledOnce();
  const tab = put("<button>Discuss</button>");
  tab.focus();
  press("KeyC", {}, tab);
  expect(app.setView).toHaveBeenLastCalledWith("chat");
  press("KeyB", {}, tab);
  expect(app.setView).toHaveBeenLastCalledWith("board");
});

it("opens the palette with ⌘K, from a text box too, and leaves ⌘K to a palette that is open", () => {
  dispose = installShortcuts();
  expect(press("KeyK", { metaKey: true }, put("<textarea></textarea>")).defaultPrevented).toBe(true);
  expect(palette.openCommandPalette).toHaveBeenCalledOnce();
  put('<section role="dialog" aria-modal="true"></section>');
  expect(press("KeyK", { metaKey: true }).defaultPrevented).toBe(false);
  expect(palette.openCommandPalette).toHaveBeenCalledOnce();
});

it.each([
  ...["text", "search", "email", "url", "password", "number", "tel", "date"].map((t) => `<input type="${t}">`),
  "<input>", "<textarea></textarea>", '<select><option>Fox</option></select>', '<div contenteditable="true"></div>',
  '<div role="textbox" tabindex="0"></div>', '<div role="combobox" tabindex="0"></div>', '<ul role="listbox" tabindex="0"></ul>',
  '<div class="xterm"><span tabindex="0" class="at"></span></div>',
])("types f, c and b in %s", (html) => {
  dispose = installShortcuts();
  const el = put(html);
  const at = el.querySelector<HTMLElement>(".at") ?? el;
  for (const code of ["KeyF", "KeyC", "KeyB"]) expect(press(code, {}, at).defaultPrevented).toBe(false);
  // Heard from the page while the box has the keyboard.
  at.focus();
  expect(press("KeyF").defaultPrevented).toBe(false);
  expect(palette.openCommandPalette).not.toHaveBeenCalled();
  expect(app.setView).not.toHaveBeenCalled();
});

it.each(['<div role="menu"></div>', '<div role="alertdialog"><button>Cancel</button></div>', '<div role="dialog"></div>', '<div role="dialog" aria-modal="true"></div>', "<dialog open></dialog>", '<div class="canvas-host"></div>'])("leaves plain letters alone while %s is on screen", (html) => {
  dispose = installShortcuts();
  put(html);
  expect(press("KeyF").defaultPrevented).toBe(false);
  expect(palette.openCommandPalette).not.toHaveBeenCalled();
});

it("leaves a letter alone when something nearer took it, it is held down, or it is part of a word being composed", () => {
  dispose = installShortcuts();
  const card = put("<div></div>");
  card.addEventListener("keydown", (e) => e.preventDefault(), { once: true });
  press("KeyF", {}, card);
  press("KeyF", { repeat: true });
  press("KeyF", { isComposing: true });
  expect(palette.openCommandPalette).not.toHaveBeenCalled();
});

it("one checkbox turns one-key shortcuts and their hints off, and the ⌘ keys stay", () => {
  dispose = installShortcuts();
  const settings = document.body.appendChild(oneKeyChoice("settings")).querySelector("input")!;
  const sheet = document.body.appendChild(oneKeyChoice("sheet")).querySelector("input")!;
  try {
    expect([settings.checked, sheet.checked]).toEqual([true, true]);
    settings.click();
    expect([settings.checked, sheet.checked]).toEqual([false, false]);
    expect(app.render).toHaveBeenCalled();
    settings.blur();
    expect(press("KeyF").defaultPrevented).toBe(false);
    expect(withShortcut(document.createElement("button"), "board").dataset.shortcut).toBe("⌘⇧B");
    expect(press("KeyK", { metaKey: true }).defaultPrevented).toBe(true);
    expect(palette.openCommandPalette).toHaveBeenCalledOnce();
  } finally {
    setOneKey(true);
  }
});

it("shows no key hints in the web app, which has no shortcuts", () => {
  platform.browserGuest = true;
  try {
    const b = withShortcut(document.createElement("button"), "chat");
    expect([b.dataset.shortcut, b.getAttribute("aria-keyshortcuts")]).toEqual([undefined, null]);
  } finally {
    platform.browserGuest = false;
  }
});

it("goes back with ⌘[ and forward with ⌘], from the message box too, but not behind a dialog", () => {
  dispose = installShortcuts();
  const field = document.body.appendChild(document.createElement("textarea"));
  expect(press("BracketLeft", { metaKey: true }, field).defaultPrevented).toBe(true);
  expect(press("BracketRight", { metaKey: true }, field).defaultPrevented).toBe(true);
  expect(nav.goBack).toHaveBeenCalledTimes(1);
  expect(nav.goForward).toHaveBeenCalledTimes(1);
  expect(app.select).not.toHaveBeenCalled();
  const popup = document.body.appendChild(document.createElement("div"));
  popup.setAttribute("role", "dialog");
  press("BracketLeft", { metaKey: true }, field);
  menu("back");
  expect(nav.goBack).toHaveBeenCalledTimes(1);
});

const wheel = (at: number, deltaX: number, deltaY = 0, target: EventTarget = document.body, more: WheelEventInit = {}) => {
  const e = new WheelEvent("wheel", { deltaX, deltaY, bubbles: true, cancelable: true });
  // happy-dom's wheel events have no keys.
  for (const [name, value] of Object.entries({ timeStamp: at, ...more })) Object.defineProperty(e, name, { value });
  target.dispatchEvent(e);
};
/** One swipe of `px`, in steps of 20 a frame apart, and its glide. */
const swipe = (at: number, px: number, target?: EventTarget, dy = 0) => {
  for (let i = 0; i < Math.abs(px) / 20; i++) wheel(at + i * 16, Math.sign(px) * 20, dy, target);
};

it("goes back and forward one place for each sideways swipe", () => {
  const undo = installNavGestures();
  swipe(1_000, -3 * SWIPE_PX);
  expect(nav.goBack).toHaveBeenCalledTimes(1);
  swipe(3_000, 2 * SWIPE_PX);
  expect(nav.goForward).toHaveBeenCalledTimes(1);
  swipe(5_000, -SWIPE_PX / 2);
  expect(nav.goBack).toHaveBeenCalledTimes(1);
  undo();
  swipe(7_000, -3 * SWIPE_PX);
  expect(nav.goBack).toHaveBeenCalledTimes(1);
});

it("leaves scrolling alone: down, sideways in something that scrolls, or with a key held", () => {
  const undo = installNavGestures();
  swipe(1_000, -3 * SWIPE_PX, undefined, 30);
  for (let i = 0; i < 40; i++) wheel(3_000 + i * 16, -20, 0, undefined, { shiftKey: true });
  const box = document.body.appendChild(document.createElement("div"));
  box.style.overflowX = "auto";
  Object.defineProperties(box, { scrollWidth: { value: 900 }, clientWidth: { value: 300 }, scrollLeft: { value: 100, writable: true } });
  const inside = box.appendChild(document.createElement("p"));
  swipe(5_000, -3 * SWIPE_PX, inside);
  expect(nav.goBack).not.toHaveBeenCalled();
  // The same swipe, started straight down.
  wheel(6_000, 0, 3, inside);
  swipe(6_016, -3 * SWIPE_PX, inside);
  expect(nav.goBack).not.toHaveBeenCalled();
  // At its left edge there is nothing left to scroll that way.
  box.scrollLeft = 0;
  swipe(7_000, 3 * SWIPE_PX, inside);
  expect(nav.goForward).not.toHaveBeenCalled();
  swipe(9_000, -3 * SWIPE_PX, inside);
  expect(nav.goBack).toHaveBeenCalledTimes(1);
  undo();
});

it("goes back and forward with the mouse's side buttons, and keeps the web view from doing it", () => {
  const undo = installNavGestures();
  const click = (button: number) => ["mousedown", "mouseup"].map((type) => {
    const e = new MouseEvent(type, { button, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e.defaultPrevented;
  });
  expect(click(3)).toEqual([true, true]);
  expect(nav.goBack).toHaveBeenCalledTimes(1);
  expect(click(4)).toEqual([true, true]);
  expect(nav.goForward).toHaveBeenCalledTimes(1);
  expect(click(0)).toEqual([false, false]);
  expect(nav.goBack).toHaveBeenCalledTimes(1);
  undo();
});
