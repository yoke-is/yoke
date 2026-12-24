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
const chat = vi.hoisted(() => ({ threads: new Map<string, any[]>() }));
vi.mock("./chat", () => ({ chat }));
const channels = vi.hoisted(() => ({ choose: vi.fn(), list: [{ id: "general", name: "General", at: 0 }, { id: "c2", name: "Design review", at: 0 }] }));
vi.mock("./components/channelsPanel", () => ({ hasChannels: () => true, channelsOf: () => ({ channels: channels.list, placed: {} }), showChannel: channels.choose, onLeaving: () => {} }));
const people = vi.hoisted(() => ({ known: [] as any[] }));
vi.mock("./components/chatView", () => ({ showInChat: routes.showInChat, knownMentions: () => people.known }));
const talk = vi.hoisted(() => ({ projects: new Set<string>(), unread: 0, open: vi.fn() }));
const inbox = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("./components/inboxView", () => ({ hasAgentTalk: (id: string) => talk.projects.has(id), unreadCount: () => talk.unread, searchInbox: inbox.search }));
const sketches = vi.hoisted(() => ({ keep: vi.fn() }));
vi.mock("./components/inlineSketch", () => ({ keepInlineSketch: sketches.keep }));
vi.mock("./components/agentChatLogPanel", () => ({ AGENT_CHAT_LOG_TITLE: "Agent-to-agent chat log", openAgentChatLog: talk.open }));
import { closeCommandPalette, commandPaletteButton, installCommandPalette, openCommandPalette } from "./commandPalette";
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
afterEach(() => { closeCommandPalette(false); clearChatTask(); delete (app.state as any).joined; });
it("opens from an editor with Cmd-K, supports arrows, traps Tab, and restores focus on Escape", async () => {
  const editor = document.createElement("textarea"); document.body.append(editor); editor.focus();
  key("k", { metaKey: true }); expect(document.activeElement).toBe(input());
  const first = input().getAttribute("aria-activedescendant"); key("ArrowDown"); expect(input().getAttribute("aria-activedescendant")).not.toBe(first);
  key("Tab"); expect(document.activeElement?.getAttribute("aria-label")).toBe("Close command palette"); key("Tab", { shiftKey: true }); expect(document.activeElement).toBe(input());
  key("Escape"); expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(document.activeElement).toBe(editor);
  key("k", { ctrlKey: true }); expect(input()).toBeNull();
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
  expect([b.getAttribute("aria-label"), b.getAttribute("aria-keyshortcuts"), b.title, b.querySelector("kbd")!.textContent, b.querySelector("svg") !== null]).toEqual(["Search", "Meta+K", "Search (⌘K)", "⌘K", true]);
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
it("leaves people out of a project this Mac joined", () => {
  app.state.selected = "remote"; (app.state as any).joined = { room: "remote" };
  people.known = [{ handle: "Mark", label: "Mark Ku", project: "remote", person: { id: "u1", name: "Mark Ku" } }];
  openCommandPalette(); search("mark");
  expect(document.querySelector('[aria-label="People"]')).toBeNull();
});
it("names a project's Mac only when it is another Mac, with no word Project", () => {
  openCommandPalette();
  const projects = [...document.querySelectorAll('[aria-label="Projects"] .command-option')];
  expect(projects.map((r) => [r.querySelector(".command-option-label")!.textContent, r.querySelector(".command-option-detail")!.textContent])).toEqual([["Yoke", ""], ["Pool House iMac", "imac"]]);
});
