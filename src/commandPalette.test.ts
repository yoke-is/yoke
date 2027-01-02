// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({
  state: { role: "host", setup: false, relayUp: true, selected: "local", view: "chat", mode: { kind: "view" }, projects: [] as any[], status: new Map() },
  call: vi.fn(), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), selectedProject: vi.fn(),
}));
const routes = vi.hoisted(() => ({ showInChat: vi.fn(), openBead: vi.fn(), openLive: vi.fn(), openDialog: vi.fn(), openReport: vi.fn(), focusSettingsSection: vi.fn() }));
vi.mock("./app", () => app);
vi.mock("./agents", () => ({ agents: { aliases: {} } }));
vi.mock("./board", () => ({ openBead: routes.openBead }));
vi.mock("./components/liveView", () => ({ openLive: routes.openLive }));
vi.mock("./components/dialogs", () => ({ openDialog: routes.openDialog }));
vi.mock("./components/reportProblem", () => ({ openReport: routes.openReport }));
vi.mock("./settings", () => ({ focusSettingsSection: routes.focusSettingsSection }));
const chat = vi.hoisted(() => ({ threads: new Map<string, any[]>(), viewer: { name: "", role: "host" } }));
vi.mock("./chat", () => ({ chat }));
const channels = vi.hoisted(() => ({ choose: vi.fn(), list: [{ id: "general", name: "General", at: 0 }, { id: "c2", name: "Design review", at: 0 }] }));
vi.mock("./components/channelsPanel", () => ({ hasChannels: () => true, channelsOf: () => ({ channels: channels.list, placed: {} }), showChannel: channels.choose, onLeaving: () => {}, onOpened: () => {} }));
const people = vi.hoisted(() => ({ known: [] as any[] }));
vi.mock("./components/chatView", () => ({ showInChat: routes.showInChat, knownMentions: () => people.known, ownHandles: () => ["Dan"], selfHandles: () => ["Dan"] }));
const talk = vi.hoisted(() => ({ projects: new Set<string>(), unread: 0, open: vi.fn() }));
const inbox = vi.hoisted(() => ({ search: vi.fn(), answer: [] as any[] }));
vi.mock("./components/inboxView", () => ({ hasAgentTalk: (id: string) => talk.projects.has(id), unreadCount: () => talk.unread, searchInbox: inbox.search, currentInbox: () => ({ answer: inbox.answer, mentions: [], replies: [] }) }));
const sketches = vi.hoisted(() => ({ keep: vi.fn() }));
vi.mock("./components/inlineSketch", () => ({ keepInlineSketch: sketches.keep }));
vi.mock("./components/agentChatLogPanel", () => ({ AGENT_CHAT_LOG_TITLE: "Agent-to-agent chat log", openAgentChatLog: talk.open }));
import { chatSearchButton, closeCommandPalette, commandPaletteButton, installCommandPalette, openCommandPalette } from "./commandPalette";
import { chatTask, clearChatTask } from "./components/chatTaskPanel";
import { textBox } from "./voice/textBox";
installCommandPalette();
const local = { id: "local", name: "Yoke", folder: "/yoke", kitchen: { host: "local", name: "yoke" } };
const remote = { id: "remote", name: "Pool House iMac", folder: "/remote", chief: "AP", kitchen: { host: "imac", name: "pool" } };
const key = (key: string, opts = {}) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
const input = () => document.querySelector<HTMLInputElement>('[role="combobox"]')!;
const search = (value: string) => { input().value = value; input().dispatchEvent(new Event("input")); };
beforeEach(() => {
  vi.clearAllMocks(); document.body.replaceChildren();
  app.state.role = "host"; app.state.setup = false; app.state.projects = [local, remote]; app.state.selected = "local"; app.state.view = "chat";
  chat.threads = new Map();
  talk.projects = new Set(); talk.unread = 0; people.known = [];
  app.state.status = new Map([["remote", { agents: [{ name: "sous", role: "sous", state: "busy" }] }]]);
  app.selectedProject.mockImplementation(() => app.state.projects.find(p => p.id === app.state.selected));
  app.select.mockImplementation((id: string) => { app.state.selected = id; });
  app.call.mockImplementation(async (_cmd, { id }) => [{ id: "yoke-abc", title: id === "remote" ? "Remote repair" : "Local repair", issue_type: "task", status: "open" }]);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); closeCommandPalette(false); clearChatTask(); delete (app.state as any).joined; });
it("opens from an editor with Cmd-K, supports arrows, traps Tab, and restores focus on Escape", async () => {
  const editor = document.createElement("textarea"); document.body.append(editor); editor.focus();
  key("k", { metaKey: true }); expect(document.activeElement).toBe(input());
  const first = input().getAttribute("aria-activedescendant"); key("ArrowDown"); expect(input().getAttribute("aria-activedescendant")).not.toBe(first);
  key("Tab", { shiftKey: true }); expect(document.activeElement?.getAttribute("aria-label")).toBe("Close command palette"); key("Tab"); expect(document.activeElement).toBe(input());
  key("Escape"); expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(document.activeElement).toBe(editor);
  key("k", { ctrlKey: true }); expect(input()).toBeNull();
});
it("closes on Escape before a listener added to the window later, as a sketch's search adds one", () => {
  const behind = vi.fn((e: KeyboardEvent) => e.stopPropagation()); window.addEventListener("keydown", behind, true);
  try {
    openCommandPalette(); key("Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(behind).not.toHaveBeenCalled();
    key("Escape"); expect(behind).toHaveBeenCalledOnce();
  } finally { window.removeEventListener("keydown", behind, true); }
});
it("searches both projects' task titles and opens the task after switching projects", async () => {
  openCommandPalette(); await vi.waitFor(() => expect(document.body.textContent).toContain("Remote repair"));
  search("remote repair"); let selectedAtOpen = ""; routes.openBead.mockImplementation(() => { selectedAtOpen = app.state.selected; });
  key("Enter"); expect(selectedAtOpen).toBe("remote"); expect(routes.openBead).toHaveBeenCalledWith("yoke-abc"); expect(app.setView).toHaveBeenCalledWith("board");
});
it("opens a task from the current project over its existing view", async () => {
  app.state.view = "memory";
  openCommandPalette(); await vi.waitFor(() => expect(document.body.textContent).toContain("Local repair"));
  search("local repair"); key("Enter");
  expect(chatTask("local")).toBe("yoke-abc");
  expect(app.select).not.toHaveBeenCalled();
  expect(app.setView).not.toHaveBeenCalled();
});
it("routes project, agent, setting and action results through existing navigation", () => {
  openCommandPalette(); search("pool house"); key("Enter"); expect(app.select).toHaveBeenCalledWith("remote");
  openCommandPalette(); search("AP"); key("Enter"); expect(routes.openLive).toHaveBeenCalledWith(remote, "sous");
  openCommandPalette(); search("autonomy"); key("Enter"); expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" }); expect(routes.focusSettingsSection).toHaveBeenCalledWith("Autonomy");
  openCommandPalette(); search("add agent"); key("Enter"); expect(routes.openDialog).toHaveBeenCalledWith("bots", "remote");
});
it.each(["Drag to capture", "Sending messages"])("finds the Settings section %s", (section) => {
  openCommandPalette(); search(section.toLowerCase()); key("Enter"); expect(routes.focusSettingsSection).toHaveBeenCalledWith(section);
});
it("notifies the caller before opening a result, and leaves it alone on Escape", () => {
  const beforeActivate = vi.fn();
  openCommandPalette(beforeActivate);
  key("Escape");
  expect(beforeActivate).not.toHaveBeenCalled();

  openCommandPalette(beforeActivate);
  search("open board");
  key("Enter");
  expect(beforeActivate).toHaveBeenCalledOnce();
  expect(app.setView).toHaveBeenCalledWith("board");
  expect(beforeActivate.mock.invocationCallOrder[0]).toBeLessThan(app.setView.mock.invocationCallOrder[0]);
});
it("leaves Settings before opening a dialog, since Settings hides the dialog layer", () => {
  for (const [query, kind] of [["add agent", "bots"], ["invite", "invite"]]) {
    vi.clearAllMocks();
    openCommandPalette(); search(query); key("Enter");
    expect(routes.openDialog).toHaveBeenCalledWith(kind, "local");
    expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
    expect(app.setMode.mock.invocationCallOrder[0]).toBeLessThan(routes.openDialog.mock.invocationCallOrder[0]);
  }
});
it("has given focus back when Report a problem opens, so the dialog can return it there", () => {
  const from = document.createElement("button");
  document.body.append(from);
  from.focus();
  let at: Element | null = null;
  routes.openReport.mockImplementationOnce(() => { at = document.activeElement; });
  openCommandPalette(); search("report a problem"); key("Enter");
  expect(routes.openReport).toHaveBeenCalledOnce();
  expect(at).toBe(from);
});
it("gives focus back to Search when Report a problem closes, though opening it redrew the sidebar", async () => {
  const report = await vi.importActual<typeof import("./components/reportProblem")>("./components/reportProblem");
  const redraw = () => document.body.replaceChildren(...[commandPaletteButton(), report.reportModal()].filter((x) => x !== null));
  app.render.mockImplementation(redraw);
  routes.openReport.mockImplementationOnce(report.openReport);
  app.call.mockImplementation(async (cmd) => (cmd === "report_preview" ? { diagnostics: "", email: null } : []));
  try {
    redraw();
    const first = document.querySelector<HTMLElement>(".command-launch")!;
    first.focus(); first.click(); search("report a problem"); key("Enter");
    expect(document.activeElement!.getAttribute("name")).toBe("email");
    expect(first.isConnected).toBe(false);
    report.escapeReport();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(document.querySelector(".command-launch"));
  } finally {
    app.render.mockReset();
  }
});
it("shows loading and failure honestly, preserves a query, and ignores a closed session's late response", async () => {
  let resolve!: (rows: any[]) => void;
  app.call.mockImplementation((_cmd, { id }) => id === "local" ? new Promise(r => { resolve = r; }) : Promise.reject(new Error("private ssh detail")));
  openCommandPalette(); search("unfindable"); await vi.waitFor(() => expect(document.body.textContent).toContain("Tasks unavailable in Pool House iMac"));
  expect(document.body.textContent).toContain("Loading tasks"); expect(document.body.textContent).not.toContain("private ssh"); expect(input().value).toBe("unfindable");
  closeCommandPalette(); resolve([{ id: "late", title: "Late task" }]); await Promise.resolve(); expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it("limits guests to shared destinations and never stacks over another modal", async () => {
  app.state.role = "guest"; app.state.projects = [local];
  openCommandPalette(); await vi.waitFor(() => expect(document.body.textContent).toContain("Local repair"));
  expect(document.body.textContent).not.toContain("Autonomy"); expect(document.body.textContent).not.toContain("Add agents"); expect(document.body.textContent).not.toContain("Open Memory"); expect(document.body.textContent).not.toContain("AP");
  expect(app.call).toHaveBeenCalledTimes(1);
  closeCommandPalette(); const modal = document.createElement("div"); modal.setAttribute("aria-modal", "true"); document.body.append(modal); openCommandPalette(); expect(input()).toBeNull();
});
it("focuses the actual message composer and restores a launcher replaced by a redraw", () => {
  const wrap = document.createElement("div"); wrap.className = "composer-wrap"; const editor = textBox({ label: "Message", className: "vc-text" }); wrap.append(editor); document.body.append(wrap);
  openCommandPalette(); search("focus message"); key("Enter"); expect(document.activeElement).toBe(editor);
  const launch = document.createElement("button"); launch.className = "command-launch"; document.body.append(launch); launch.focus(); openCommandPalette();
  const replacement = launch.cloneNode(true) as HTMLElement; launch.replaceWith(replacement); closeCommandPalette(); expect(document.activeElement).toBe(replacement);
});
it("selects the top-ranked match on every query change, while preserving selection only for incoming data", () => {
  app.state.projects = [{ ...local, folder: "/repair" }, { ...remote, name: "Repair" }];
  openCommandPalette(); search("repair");
  expect(document.querySelector('[aria-selected="true"]')?.textContent).toContain("Repair");
  key("Enter"); expect(app.select).toHaveBeenCalledWith("remote");
});
it("includes conditional settings only when the same reads used by Settings make them available", async () => {
  app.call.mockImplementation(async (cmd: string) => cmd === "get_settings" ? { bots: { aliases: { grok: {} } } } : cmd === "voice_status" ? { available: true } : cmd === "voice_voiceprint" ? null : []);
  openCommandPalette(); await vi.waitFor(() => expect(document.body.textContent).toContain("Your voice"));
  expect(document.body.textContent).toContain("Try a bot");
  search("voiceprint"); key("Enter"); expect(routes.focusSettingsSection).toHaveBeenCalledWith("Your voice");
  app.call.mockRejectedValue(new Error("unavailable")); openCommandPalette(); await Promise.resolve(); await Promise.resolve();
  expect(document.body.textContent).not.toContain("Your voice"); expect(document.body.textContent).not.toContain("Try a bot");
});

it.each(["message", "terminal"])("leaves Ctrl-K unhandled for the %s editor", (kind) => {
  const wrap = document.createElement("div"); wrap.className = kind === "terminal" ? "xterm" : "composer-wrap";
  const editor = document.createElement("textarea"); wrap.append(editor); document.body.append(wrap); editor.focus();
  const reached = vi.fn(); editor.addEventListener("keydown", reached);
  const event = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
  expect(editor.dispatchEvent(event)).toBe(true);
  expect(reached).toHaveBeenCalledOnce(); expect(event.defaultPrevented).toBe(false); expect(input()).toBeNull();
  key("k", { metaKey: true }); expect(document.activeElement).toBe(input());
});

it("finds a past message across projects, marks the match, and opens that thread at it", () => {
  chat.threads = new Map([
    ["local", [{ type: "sent", id: "m1", at: 1, text: "Where is the invoice draft?", to: "local", label: "AD", author: { name: "Lena", role: "host" } }]],
    ["remote", [{ type: "sent", id: "m2", at: 5, text: "Ship it", to: "remote", label: "AP" }, { type: "reply", id: "m2", at: 6, file: "f", seq: 0, is_final: true, text: "Sent the invoice to Dana" }]],
  ]);
  openCommandPalette(); search("invoice");
  const rows = [...document.querySelectorAll('[aria-label="Messages"] .command-option')];
  expect(rows.map((r) => [r.querySelector(".command-option-label")!.firstChild!.textContent, r.querySelector(".command-option-detail")!.textContent, r.querySelector("mark")!.textContent])).toEqual([["AP", "Pool House iMac", "invoice"], ["Lena", "Yoke", "invoice"]]);
  key("Enter");
  expect(app.select).toHaveBeenCalledWith("remote"); expect(app.setMode).toHaveBeenCalledWith({ kind: "view" }); expect(routes.showInChat).toHaveBeenCalledWith("remote", "m2#0");
});
it("searches chats from the bar across projects without fetching tasks or offering commands", () => {
  chat.threads = new Map([
    ["local", [{ type: "sent", id: "m1", at: 1, text: "Yoke invoice draft", to: "local", label: "AD" }]],
    ["remote", [{ type: "sent", id: "m2", at: 2, text: "Ship it", to: "remote", label: "AP" }, { type: "reply", id: "m2", at: 3, file: "f", seq: 0, is_final: true, text: "Yoke invoice ready" }]],
  ]);
  const launch = chatSearchButton();
  document.body.append(launch);
  launch.click();
  expect([input().getAttribute("aria-label"), document.activeElement === input()]).toEqual(["Search chats", true]);
  expect(app.call).not.toHaveBeenCalled();
  search("Yoke");
  expect([...document.querySelectorAll('#command-results [role="group"]')].map((e) => e.getAttribute("aria-label"))).toEqual(["Messages"]);
  expect(shownKeys()).toEqual(["Yoke invoice ready", "Yoke invoice draft"]);
  key("Enter");
  expect(routes.showInChat).toHaveBeenCalledWith("remote", "m2#0");
  expect(app.select).toHaveBeenCalledWith("remote");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it("keeps the bar's chat search in message mode after clearing its filters", () => {
  chat.threads = talkOf();
  chatSearchButton().click();
  expect(shownKeys()).toEqual([]);
  expect(document.querySelector(".command-status")!.textContent).toBe("Type to search chats.");
  search("l");
  expect(shownKeys()).toEqual([]);
  expect(document.querySelector(".command-status")!.textContent).toBe("Keep typing to search chats.");
  search("launch");
  expect(shownKeys()).toEqual(["Launch lunch", "Launch looks good", "Launch plan https://plow.co/plan"]);
  search("launch is:thread");
  expect(shownKeys()).toEqual(["Launch looks good", "Launch plan https://plow.co/plan"]);
  pill("Clear").click();
  expect([input().value, pressed(), shownKeys().length]).toEqual(["launch", [], 3]);
  expect(document.querySelector('[aria-label="Inbox"]')).toBeNull();
  search("zqxv-no-message");
  expect(document.querySelector(".command-status")!.textContent).toBe("No matching messages.");
});
it("returns focus to the bar's search after polling replaced its button", () => {
  const launch = chatSearchButton();
  document.body.append(commandPaletteButton(), launch);
  launch.click();
  const replacement = chatSearchButton();
  launch.replaceWith(replacement);
  closeCommandPalette();
  expect(document.activeElement).toBe(replacement);
});
it("lets a Viewer search only projects held by their window, without the host's Activity filter", () => {
  app.state.role = "guest";
  app.state.projects = [local];
  (app.state as any).joined = [{ room: "local", member: "viewer", name: "Viewer", access: "viewer", admitted: true }];
  chat.threads = new Map([
    ["local", [{ type: "sent", id: "mine", at: 1, text: "Window-visible search text", to: "local", label: "AD" }]],
    ["remote", [{ type: "sent", id: "other", at: 2, text: "Other-window search text", to: "remote", label: "AP" }]],
  ]);
  chatSearchButton().click(); search("search text");
  expect(shownKeys()).toEqual(["Window-visible search text"]);
  expect([...document.querySelectorAll(".command-filters button")].map((b) => b.textContent)).not.toContain("In Activity");
  expect(app.call).not.toHaveBeenCalled();
});
it.each(["Yoke", "Open Board"])("keeps an exact %s destination ahead of a matching chat message", (query) => {
  chat.threads = new Map([["local", [
    { type: "sent", id: "m-destination", at: 1, text: "Yoke open board", to: "local", label: "AD" },
  ]]]);
  openCommandPalette(); search(query); key("Enter");
  expect(routes.showInChat).not.toHaveBeenCalled();
  if (query === "Yoke") expect(app.select).toHaveBeenCalledWith("local");
  else expect(app.setView).toHaveBeenCalledWith("board");
});
it.each(["Local repair", "yoke-abc", "task-abc"])("opens an exact task match for %s before a message mentioning it", async (query) => {
  chat.threads = new Map([["local", [
    { type: "sent", id: "m-task", at: 1, text: "Local repair yoke-abc task-abc", to: "local", label: "AD" },
  ]]]);
  openCommandPalette();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Local repair"));
  search(query);
  expect(document.querySelector('#command-results [role="group"]')!.getAttribute("aria-label")).toBe("Tasks");
  key("Enter");
  expect(routes.showInChat).not.toHaveBeenCalled();
  expect(chatTask("local")).toBe("yoke-abc");
});
it.each(["yoke-abc", "task-abc"])("keeps exact task ID %s in the preview ahead of its children", async (query) => {
  app.state.projects = [local];
  chat.threads = new Map([["local", Array.from({ length: 50 }, (_, n) => ({ type: "sent", id: `m-id-${n}`, at: n, text: "yoke-abc task-abc notes", to: "local", label: "AD" }))]]);
  app.call.mockImplementation(async (cmd: string) => cmd === "beads_list"
    ? ["yoke-abc.1", "yoke-abc.2", "yoke-abc.3", "yoke-abc"].map((id) => ({ id, title: "Work", issue_type: "task", status: "open" })) : []);
  openCommandPalette();
  await vi.waitFor(() => expect(document.querySelectorAll('[aria-label="Tasks"] .command-option')).toHaveLength(4));
  search(query); key("Enter");
  expect(routes.showInChat).not.toHaveBeenCalled();
  expect(chatTask("local")).toBe("yoke-abc");
});
it.each(["Local rep", "yoke-ab", "task-ab"])("keeps a uniquely identified task prefix %s ahead of messages", async (query) => {
  app.state.projects = [local];
  chat.threads = new Map([["local", [{ type: "sent", id: "m-prefix", at: 1, text: "Local repair yoke-abc task-abc", to: "local", label: "AD" }]]]);
  openCommandPalette();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Local repair"));
  search(query);
  expect(document.querySelector('#command-results [role="group"]')!.getAttribute("aria-label")).toBe("Tasks");
  key("Enter");
  expect(routes.showInChat).not.toHaveBeenCalled();
  expect(chatTask("local")).toBe("yoke-abc");
});
it("keeps a mid-title task match ahead of many matching messages", async () => {
  chat.threads = new Map([["local", Array.from({ length: 50 }, (_, n) => ({ type: "sent", id: `m-repair-${n}`, at: n, text: `repair notes ${n}`, to: "local", label: "AD" }))]]);
  openCommandPalette();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Local repair"));
  search("repair");
  expect(document.querySelectorAll('[aria-label="Messages"] .command-option')).toHaveLength(50);
  expect(document.querySelector('[aria-selected="true"] .command-option-label')!.textContent).toBe("Local repair");
  key("Enter");
  expect(chatTask("local")).toBe("yoke-abc");
  expect(routes.showInChat).not.toHaveBeenCalled();
});
it("keeps a later chat destination above message hits after an exact task", async () => {
  chat.threads = new Map([["local", [{ type: "sent", id: "m-channel", at: 1, text: "Design review notes", to: "local", label: "AD" }]]]);
  app.call.mockImplementation(async (cmd: string) => cmd === "beads_list" ? [{ id: "yoke-design", title: "Design review", issue_type: "task", status: "open" }] : []);
  openCommandPalette();
  await vi.waitFor(() => expect(document.querySelectorAll('[aria-label="Tasks"] .command-option')).toHaveLength(2));
  search("design review");
  expect([...document.querySelectorAll("#command-results [role=group]")].map((g) => g.getAttribute("aria-label"))).toEqual(["Tasks", "Chats", "Messages", "Inbox"]);
});
it.each([false, true])("preserves only a chosen message while task matches finish loading (%s)", async (picked) => {
  app.state.projects = [local];
  chat.threads = new Map([["local", [{ type: "sent", id: "m-pending", at: 1, text: "task-abc notes", to: "local", label: "AD" }]]]);
  let finish!: (tasks: object[]) => void;
  const pending = new Promise<object[]>((resolve) => { finish = resolve; });
  app.call.mockImplementation(async (cmd: string) => cmd === "beads_list" ? pending : []);
  openCommandPalette(); search("task-abc");
  if (picked) { key("ArrowDown"); key("ArrowUp"); }
  finish([{ id: "yoke-abc", title: "Local repair", issue_type: "task", status: "open" }]);
  await vi.waitFor(() => expect(document.querySelector('[aria-label="Tasks"]')).not.toBeNull());
  expect(document.querySelector('[aria-selected="true"]')!.closest('[role="group"]')!.getAttribute("aria-label")).toBe(picked ? "Messages" : "Tasks");
  key("Enter");
  if (picked) expect(routes.showInChat).toHaveBeenCalledWith("local", "m-pending");
  else expect(chatTask("local")).toBe("yoke-abc");
});
it("keeps a chosen task visible when later tasks move it into overflow", async () => {
  chat.threads = new Map([["local", Array.from({ length: 50 }, (_, n) => ({ type: "sent", id: `m-late-${n}`, at: n, text: "repair notes", to: "local", label: "AD" }))]]);
  let finish!: (tasks: object[]) => void;
  const pending = new Promise<object[]>((resolve) => { finish = resolve; });
  app.call.mockImplementation(async (cmd: string, args: { id?: string } = {}) => cmd !== "beads_list" ? [] : args.id === "remote" ? pending : [{ id: "yoke-local", title: "Discuss repair", issue_type: "task", status: "open" }]);
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  try {
    openCommandPalette();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Discuss repair"));
    search("repair"); key("ArrowDown"); key("ArrowUp");
    scroll.mockClear();
    finish(Array.from({ length: 3 }, (_, n) => ({ id: `yoke-remote-${n}`, title: `Repair ${n}`, issue_type: "task", status: "open" })));
    await vi.waitFor(() => expect(document.querySelector('[aria-selected="true"]')!.closest('[role="group"]')!.getAttribute("aria-label")).toBe("More tasks"));
    expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
    expect(scroll.mock.contexts.at(-1)).toBe(document.querySelector('[aria-selected="true"]'));
  } finally { scroll.mockRestore(); }
});
it("leaves the list where the person scrolled it when later tasks don't move the chosen result", async () => {
  let finish!: (tasks: object[]) => void;
  const pending = new Promise<object[]>((resolve) => { finish = resolve; });
  app.call.mockImplementation(async (cmd: string, args: { id?: string } = {}) => cmd !== "beads_list" ? [] : args.id === "remote" ? pending : Array.from({ length: 3 }, (_, n) => ({ id: `yoke-local-${n}`, title: `Repair ${n}`, issue_type: "task", status: "open" })));
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  try {
    openCommandPalette();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Repair 2"));
    const list = document.querySelector<HTMLElement>(".command-results")!;
    const chosen = () => document.querySelector('[aria-selected="true"]')!.textContent;
    search("repair"); key("ArrowDown");
    const before = chosen();
    scroll.mockClear();
    list.scrollTop = 500;
    finish([{ id: "yoke-remote", title: "Discuss repair", issue_type: "task", status: "open" }]);
    await vi.waitFor(() => expect(list.textContent).toContain("Discuss repair"));
    expect(chosen()).toBe(before);
    expect(scroll).not.toHaveBeenCalled();
    expect(list.scrollTop).toBe(500);
  } finally { scroll.mockRestore(); }
});
it("goes back to the top with the highlight when the chosen message is no longer listed", async () => {
  const thread = Array.from({ length: 50 }, (_, n) => ({ type: "sent", id: `m-old-${n}`, at: n, text: "repair notes", to: "local", label: "AD" }));
  chat.threads = new Map([["local", thread]]);
  let finish!: (tasks: object[]) => void;
  const pending = new Promise<object[]>((resolve) => { finish = resolve; });
  app.call.mockImplementation(async (cmd: string, args: { id?: string } = {}) => cmd !== "beads_list" ? [] : args.id === "remote" ? pending : [{ id: "yoke-local", title: "Repair first", issue_type: "task", status: "open" }]);
  openCommandPalette();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Repair first"));
  const list = document.querySelector<HTMLElement>(".command-results")!;
  const chosen = () => list.querySelector('[aria-selected="true"]')!;
  search("repair");
  // Up from the first: the Inbox search, then the oldest message listed.
  key("ArrowUp"); key("ArrowUp");
  expect(chosen().closest('[role="group"]')!.getAttribute("aria-label")).toBe("Messages");
  list.scrollTop = 500;
  thread.push({ type: "sent", id: "m-new", at: 99, text: "repair notes", to: "local", label: "AD" });
  finish([{ id: "yoke-remote", title: "Discuss repair", issue_type: "task", status: "open" }]);
  await vi.waitFor(() => expect(list.textContent).toContain("Discuss repair"));
  expect(chosen()).toBe(list.querySelector(".command-option"));
  expect(list.scrollTop).toBe(0);
});
it("shows the first result's group heading after a new query", async () => {
  chat.threads = new Map([["local", Array.from({ length: 50 }, (_, n) => ({ type: "sent", id: `m-scroll-${n}`, at: n, text: "repair notes", to: "local", label: "AD" }))]]);
  openCommandPalette();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Local repair"));
  const list = document.querySelector<HTMLElement>(".command-results")!;
  list.scrollTop = 500;
  search("repair");
  expect(list.scrollTop).toBe(0);
});
it("shows a matching thread reply after a task preview without dropping tasks", async () => {
  chat.threads = new Map([["local", [
    { type: "sent", id: "m-search", at: 1, text: "Planning", to: "local", label: "AD" },
    { type: "reply", id: "m-search", at: 2, file: "answer.md", seq: 0, is_final: true, text: "A feature only in this reply" },
  ]]]);
  app.call.mockImplementation(async (cmd: string, { id }: { id?: string } = {}) => cmd === "beads_list"
    ? Array.from({ length: 80 }, (_, n) => ({ id: `${id}-${n}`, title: `Feature backlog ${n}`, issue_type: "task", status: "closed" }))
    : []);
  openCommandPalette();
  await vi.waitFor(() => expect(document.querySelectorAll('[aria-label="Tasks"] .command-option')).toHaveLength(160));
  search("feature");
  expect([...document.querySelectorAll("#command-results [role=group]")].map((g) => g.getAttribute("aria-label"))).toEqual(["Tasks", "Messages", "More tasks", "Inbox"]);
  expect(document.querySelectorAll('[aria-label="Tasks"] .command-option')).toHaveLength(3);
  expect(document.querySelectorAll('[aria-label="More tasks"] .command-option')).toHaveLength(157);
  key("ArrowDown"); key("ArrowDown"); key("ArrowDown");
  expect(document.querySelector('[aria-selected="true"] .command-snippet')!.textContent).toBe("A feature only in this reply");
  key("Enter");
  expect(routes.showInChat).toHaveBeenCalledWith("local", "m-search#0");
});
it("ends every search with Search the Inbox, which opens the Inbox showing all that match", () => {
  chat.threads = new Map([["local", [{ type: "sent", id: "m1", at: 1, text: "deploy note", to: "local", label: "AD" }]]]);
  openCommandPalette(); search("  deploy ");
  const groups = [...document.querySelectorAll<HTMLElement>("#command-results [role=group]")].map((g) => g.getAttribute("aria-label"));
  expect(groups.at(-1)).toBe("Inbox");
  const row = document.querySelector<HTMLElement>('[aria-label="Inbox"] .command-option')!;
  expect(row.textContent).toBe("Search the Inbox for “deploy”Show all that match");
  // Enter still opens the best match; ↑ from the top wraps round to the Inbox row.
  key("ArrowUp"); key("Enter");
  expect(inbox.search).toHaveBeenCalledWith("deploy");
  expect(document.querySelector('[role="combobox"]')).toBeNull();
  // An empty search has nothing to look for.
  openCommandPalette();
  expect(document.querySelector('[aria-label="Inbox"]')).toBeNull();
  // A search nothing else matches still says so above the Inbox row.
  search("qqzzxx");
  expect(document.querySelector(".command-status")!.textContent).toContain("No matching destinations.");
  expect(document.querySelectorAll(".command-option")).toHaveLength(1);
});
it("offers a guest no Inbox search", () => {
  app.state.role = "guest"; app.state.projects = [local];
  openCommandPalette(); search("deploy");
  expect(document.querySelector('[aria-label="Inbox"]')).toBeNull();
});
it("searches a guest's own rooms only", () => {
  app.state.role = "guest"; app.state.projects = [local];
  chat.threads = new Map([["local", [{ type: "sent", id: "m1", at: 1, text: "room note", to: "local", label: "AD" }]], ["remote", [{ type: "sent", id: "m2", at: 2, text: "host note", to: "remote", label: "AP" }]]]);
  openCommandPalette(); search("note");
  expect([...document.querySelectorAll('[aria-label="Messages"] .command-snippet')].map((r) => r.textContent)).toEqual(["room note"]);
});

it("opens a project's agent-to-agent log from any view, with what's new between its agents", () => {
  talk.projects = new Set(["local"]); talk.unread = 7; app.state.view = "board"; app.state.selected = "remote";
  openCommandPalette(); search("agent conversations");
  const group = document.querySelector('[role="group"][aria-label="Agent conversations"]')!;
  expect(group.textContent).toContain("Yoke"); expect(group.textContent).toContain("Agent-to-agent chat log · 7 new");
  expect(group.textContent).not.toContain("Pool House iMac");
  key("Enter");
  expect(app.select).toHaveBeenCalledWith("local"); expect(talk.open).toHaveBeenCalledWith("local"); expect(app.setView).not.toHaveBeenCalled();
});
it("opens another of the person's Macs' own log, once its agents have talked", () => {
  talk.projects = new Set(["remote"]); talk.unread = 0;
  openCommandPalette(); search("agent conversations");
  expect(document.querySelector('[role="group"][aria-label="Agent conversations"]')!.textContent).toContain("Pool House iMac");
  key("Enter");
  expect(app.select).toHaveBeenCalledWith("remote"); expect(talk.open).toHaveBeenCalledWith("remote");
});
it("Open Chat closes an open sketch with its drawing kept", () => {
  openCommandPalette(); search("open chat"); key("Enter");
  expect(app.setView).toHaveBeenCalledWith("chat"); expect(sketches.keep).toHaveBeenCalledWith(app.state.selected);
});
it("the sidebar's Search is a magnifier with its ⌘K hint, and opens the palette", () => {
  const b = commandPaletteButton(); document.body.append(b);
  expect([b.getAttribute("aria-label"), b.getAttribute("aria-keyshortcuts"), b.title, b.querySelector("kbd")!.textContent, b.querySelector("svg") !== null]).toEqual(["Search", "F Meta+K", "Search (F or ⌘K)", "⌘K", true]);
  b.click();
  expect(input()).not.toBeNull();
});
it("heads each kind once, even when its matches rank apart, and keeps the best match first", async () => {
  app.call.mockImplementation(async (_cmd, { id }) => id === "local"
    ? [{ id: "yoke-a1", title: "a", issue_type: "task", status: "open" }, { id: "yoke-a2", title: "Agents tidy", issue_type: "task", status: "open" }, { id: "yoke-a3", title: "Tidy the readme", issue_type: "task", status: "open" }]
    : []);
  openCommandPalette(); await vi.waitFor(() => expect(document.body.textContent).toContain("Tidy the readme"));
  search("a");
  const headings = [...document.querySelectorAll('[role="listbox"] h2, #command-results h2')].map((x) => x.textContent);
  expect(headings.length).toBeGreaterThan(1);
  expect(new Set(headings).size).toBe(headings.length);
  expect(headings[0]).toBe("Tasks");
  // The rows run in the order shown, so the arrows and Enter follow it.
  const rows = [...document.querySelectorAll<HTMLElement>(".command-option")];
  expect(rows.map((r) => r.id)).toEqual(rows.map((_, i) => `command-result-${i}`));
  expect(rows[0].querySelector(".command-option-label")!.textContent).toBe("a");
});

it("draws each result as the @ menu does: an icon, the name, and its detail on a line below", () => {
  openCommandPalette(); search("pool house");
  const row = document.querySelector<HTMLElement>('[aria-label="Projects"] .command-option')!;
  expect(row.firstElementChild!.matches("svg.icon")).toBe(true);
  const text = row.querySelector(".command-option-text")!;
  expect([text.querySelector(".command-option-label")!.textContent, text.querySelector(".command-option-detail")!.textContent]).toEqual(["Pool House iMac", "imac"]);
  expect(document.querySelector('[aria-label="Projects"]')!.classList.contains("command-group")).toBe(true);
  expect(row.title).toBe("Pool House iMac\nimac");
});
it("offers the open project's people and chats, and opens a person's page or the chat", async () => {
  people.known = [
    { handle: "Mark", label: "Mark Ku", project: "local", person: { id: "u1", name: "Mark Ku", self: false } },
    { handle: "Mark", label: "Mark Ku", project: "local", person: { id: "u1", name: "Mark Ku", self: false } },
    { handle: "AP", label: "AP", project: "local", cook: true },
  ];
  openCommandPalette(); search("mark");
  const group = document.querySelector('[aria-label="People"]')!;
  expect([...group.querySelectorAll(".command-option")].map((r) => r.textContent)).toEqual(["Mark KuYoke"]);
  key("Enter"); expect(app.setMode).toHaveBeenCalledWith({ kind: "people", person: expect.stringContaining("u1") });

  openCommandPalette(); search("design");
  expect(document.querySelector('[aria-label="Chats"] .command-option-label')!.textContent).toBe("#Design-review");
  key("Enter"); expect(app.select).toHaveBeenCalledWith("local"); expect(app.setView).toHaveBeenCalledWith("chat"); expect(channels.choose).toHaveBeenCalledWith("local", "c2");
});
it("spells a person's name as they do, and finds them by it", () => {
  people.known = [{ handle: "drodio", label: "drodio", project: "local", person: { id: "u2", name: "drodio", self: false } }];
  openCommandPalette(); search("drodio");
  expect(document.querySelector('[aria-label="People"] .command-option-label')!.textContent).toBe("DROdio");
});
it("leaves people out of a project this Mac joined", () => {
  app.state.selected = "remote"; (app.state as any).joined = [{ room: "remote" }];
  people.known = [{ handle: "Mark", label: "Mark Ku", project: "remote", person: { id: "u1", name: "Mark Ku" } }];
  openCommandPalette(); search("mark");
  expect(document.querySelector('[aria-label="People"]')).toBeNull();
});
it("names a project's Mac only when it is another Mac, with no word Project", () => {
  openCommandPalette();
  const projects = [...document.querySelectorAll('[aria-label="Projects"] .command-option')];
  expect(projects.map((r) => [r.querySelector(".command-option-label")!.textContent, r.querySelector(".command-option-detail")!.textContent])).toEqual([["Yoke", ""], ["Pool House iMac", "imac"]]);
});

const kim = { id: "u2", name: "Kim Lee", role: "guest" };
const inReplyTo = (id: string) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: "Owner", text: "x" })}\n[End quoted Yoke message]`;
const talkOf = () => new Map([["local", [
  { type: "sent", id: "plan", at: 1, text: "Launch plan https://plow.co/plan", to: "local", label: "AD" },
  { type: "sent", id: "kims", at: 2, text: "Launch looks good", to: "local", label: "AD", author: kim, context: inReplyTo("plan") },
  { type: "sent", id: "alone", at: 3, text: "Launch lunch", to: "local", label: "AD", author: kim },
]]]);
const pill = (name: string) => [...document.querySelectorAll<HTMLElement>(".command-filters button")].find((b) => b.textContent === name)!;
const shownKeys = () => [...document.querySelectorAll('[aria-label="Messages"] .command-snippet')].map((x) => x.textContent);
const pressed = () => [...document.querySelectorAll('.command-filters [aria-pressed="true"]')].map((b) => b.textContent);
it("narrows to messages with the toggles and modifiers together, and Clear removes them all but keeps the words", () => {
  chat.threads = talkOf(); inbox.answer = [{ project: "local", key: "kims", at: 2, text: "Launch looks good" }, { project: "remote", key: "plan", at: 1, text: "" }];
  openCommandPalette(); search("launch");
  expect(pill("Clear").hidden).toBe(true);
  expect(shownKeys()).toEqual(["Launch lunch", "Launch looks good", "Launch plan https://plow.co/plan"]);
  // A modifier still being typed changes nothing yet.
  search("launch with:@");
  expect(shownKeys()).toHaveLength(3);
  expect(document.querySelector('[aria-label="Inbox"]')!.textContent).toContain("Search the Inbox for “launch”");
  search("launch is:thread");
  expect(pressed()).toEqual(["Threads only"]);
  expect(shownKeys()).toEqual(["Launch looks good", "Launch plan https://plow.co/plan"]);
  expect(document.querySelector('[aria-label="Inbox"]')).toBeNull();
  pill("From me").click();
  expect(shownKeys()).toEqual(["Launch plan https://plow.co/plan"]);
  pill("From me").click(); pill("In Activity").click();
  expect(shownKeys()).toEqual(["Launch looks good"]);
  pill("Has a link").click();
  expect(document.querySelector(".command-status")!.textContent).toBe("No matching messages.");
  pill("Clear").focus(); pill("Clear").click();
  expect([input().value, pressed(), pill("Clear").hidden, document.activeElement === input()]).toEqual(["launch", [], true, true]);
  expect(shownKeys()).toHaveLength(3);
});
it("turns off Threads only however it was turned on, and lists every message a filter keeps with no words", () => {
  chat.threads = talkOf();
  openCommandPalette(); search("launch is:thread");
  pill("Threads only").click();
  expect([input().value, pressed()]).toEqual(["launch", []]);
  search(""); pill("Has a link").click();
  expect(shownKeys()).toEqual(["Launch plan https://plow.co/plan"]);
  search("with:@dan"); pill("Has a link").click();
  expect(shownKeys()).toEqual(["Launch looks good", "Launch plan https://plow.co/plan"]);
});
it("finds what an agent the host renamed wrote by its own name", async () => {
  (await import("./agents")).agents.aliases = { local: { "researcher-1": "Scout" } };
  chat.threads = new Map([["local", [
    { type: "sent", id: "ask", at: 1, text: "Why is it slow?", to: "local", label: "AD" },
    { type: "reply", id: "ask", at: 2, file: "r.md", seq: null, is_final: false, text: "No index", from: "Scout" },
  ]]]);
  openCommandPalette(); search("with:@researcher-1");
  expect(shownKeys()).toEqual(["No index", "Why is it slow?"]);
});
it("takes a whole name in one project as that person alone in every project", () => {
  const thread = (project: string, name: string) => [
    { type: "sent", id: `${project}-a`, at: 1, text: `${name} asks`, to: project, label: "AD", author: { id: name, name, role: "guest" } },
    { type: "reply", id: `${project}-a`, at: 2, file: "r.md", seq: null, is_final: true, text: `${name} answered` },
  ];
  chat.threads = new Map([["local", thread("local", "Kim")], ["remote", thread("remote", "Kimberly")]]);
  openCommandPalette(); search("with:@ki");
  expect(shownKeys().sort()).toEqual(["Kim answered", "Kim asks", "Kimberly answered", "Kimberly asks"]);
  search("with:@kim");
  expect(shownKeys().sort()).toEqual(["Kim answered", "Kim asks"]);
});
it("reaches every toggle and Clear with Tab, and the arrows go back to the results", () => {
  chat.threads = talkOf();
  openCommandPalette(); pill("From me").click(); input().focus();
  const stops: (string | null)[] = [];
  for (let i = 0; i < 8; i++) { key("Tab"); stops.push(document.activeElement!.getAttribute("aria-label") ?? document.activeElement!.textContent); }
  expect(stops).toEqual(["From me", "Includes me", "Has a link", "Threads only", "In Activity", "Clear", "Close command palette", "Search commands"]);
  key("Tab"); key("Tab"); key("Tab", { shiftKey: true });
  expect(document.activeElement).toBe(pill("From me"));
  key("ArrowDown");
  expect(document.activeElement).toBe(input());
});
it("offers a guest no In Activity, since their Mac has no Inbox", () => {
  app.state.role = "guest"; app.state.projects = [local];
  openCommandPalette();
  expect([...document.querySelectorAll(".command-filters button")].map((b) => b.textContent)).toEqual(["From me", "Includes me", "Has a link", "Threads only", "Clear"]);
});

/** The sidebar's magnifier, as laid out at `rect`; jsdom lays nothing out itself. */
function glassAt(rect: Partial<DOMRect>) {
  const glass = commandPaletteButton(); document.body.append(glass);
  glass.getBoundingClientRect = () => rect as DOMRect;
}
const placed = () => {
  const el = document.querySelector<HTMLElement>(".command-scrim")!;
  return [el.classList.contains("beside"), el.style.getPropertyValue("--at-left"), el.style.getPropertyValue("--at-top")];
};
it("keeps chat search centered on resize while the general palette follows the magnifier", async () => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
  glassAt({ left: 14, right: 42, top: 12, bottom: 40, width: 28, height: 28 });
  vi.stubGlobal("innerWidth", 302);
  chatSearchButton().click();
  expect(placed()[0]).toBe(false);
  window.dispatchEvent(new Event("resize"));
  await new Promise(requestAnimationFrame);
  expect(placed()[0]).toBe(false);
  closeCommandPalette();
  openCommandPalette();
  window.dispatchEvent(new Event("resize"));
  await new Promise(requestAnimationFrame);
  expect(placed()).toEqual([true, "50px", "6px"]);
});
it("opens to the right of the sidebar's magnifier, and under it where there is no room beside it", () => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
  glassAt({ left: 14, right: 42, top: 12, bottom: 40, width: 28, height: 28 });
  vi.stubGlobal("innerWidth", 302); openCommandPalette();
  expect(placed()).toEqual([true, "50px", "6px"]);
  closeCommandPalette(); vi.stubGlobal("innerWidth", 301); openCommandPalette();
  expect(placed()).toEqual([true, "12px", "46px"]);
});
it("opens at the top of the window when the magnifier isn't on screen", () => {
  openCommandPalette(); expect(placed()[0]).toBe(false); closeCommandPalette();
  glassAt({ left: -218, right: -190, top: 12, bottom: 40, width: 28, height: 28 });
  openCommandPalette(); expect(placed()[0]).toBe(false);
});

it("marks a result that only the host sees, and no other", () => {
  const sent = (id: string, at: number, text: string) => ({ type: "sent", id, at, text, to: "local", label: "AD", author: { name: "You", role: "host" } });
  chat.threads = new Map([["local", [sent("m1", 1, "<!-- yoke:imessage {\"chat\":\"c\",\"message\":\"m\"} Private. -->\nZebra xylophone"), { type: "reply", id: "m1", at: 2, file: "f", seq: 0, is_final: true, text: "Zebra noted" }, sent("m3", 3, "Zebra crossing")]]]);
  openCommandPalette(); search("zebra");
  const rows = [...document.querySelectorAll('[aria-label="Messages"] .command-option')];
  expect(rows.map((r) => [r.querySelector(".command-snippet")!.textContent, r.hasAttribute("data-host-only")])).toEqual([["Zebra crossing", false], ["Zebra noted", true], ["Zebra xylophone", true]]);
});

it("opens beside inline Sketch pickers while still refusing app dialogs", () => {
  const host = document.createElement("div"); host.className = "canvas-host";
  host.innerHTML = '<div role="dialog" aria-modal="true"><button>Stroke</button></div>';
  document.body.append(host);
  openCommandPalette(); expect(input()).not.toBeNull();
  closeCommandPalette();
  const dialog = document.createElement("div"); dialog.setAttribute("aria-modal", "true"); document.body.append(dialog);
  openCommandPalette(); expect(input()).toBeNull();
});
