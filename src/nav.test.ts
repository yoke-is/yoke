// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => {
  const state = { mode: { kind: "view" } as { kind: string }, view: "chat", selected: "a" as string | null, projects: [{ id: "a" }, { id: "b" }] as { id: string; on_mac?: true }[], joined: [] as { room: string }[] };
  return {
    state,
    /** As app.ts answers it: the Inbox, or the viewer's own under People. */
    inboxShown: () => { const m = state.mode as { kind: string; person?: string; inbox?: true }; return m.kind === "inbox" || (m.kind === "people" && !!m.inbox && m.person === "you"); },
    render: vi.fn(),
    select: vi.fn((id: string) => { state.selected = id; state.mode = { kind: "view" }; }),
    setMode: vi.fn((m: { kind: string }) => { state.mode = m; }),
    setView: vi.fn((v: string, _threads?: boolean) => { state.view = v; }),
  };
});
const board = vi.hoisted(() => ({ task: null as string | null, label: null as string | null, dropped: 0, notify: null as null | (() => void) }));
vi.mock("./app", () => app);
const web = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("./platform", () => web);
vi.mock("./board", () => ({
  boardTask: () => board.task,
  boardLabel: () => board.label,
  filterBoardLabel: (label: string | null) => { board.label = label; },
  forgetLeftBoard: vi.fn(),
  closeBoardTask: vi.fn(() => { board.task = null; }),
  landOn: vi.fn(() => () => { board.dropped++; }),
  openBead: vi.fn((id: string) => { board.task = id; }),
  onBoardTask: (fn: () => void) => { board.notify = fn; },
}));
const chatPanel = vi.hoisted(() => ({ task: null as string | null, inbox: null as { project: string; id: string } | null }));
vi.mock("./components/chatTaskPanel", () => ({
  chatTask: () => chatPanel.task,
  clearChatTask: vi.fn(() => { chatPanel.task = null; chatPanel.inbox = null; }),
  inboxTaskRequest: () => (app.inboxShown() ? chatPanel.inbox : null),
  openInboxTask: vi.fn((project: string, id: string) => { chatPanel.inbox = { project, id }; }),
  openChatTask: vi.fn((_p: string, id: string) => { chatPanel.task = id; }),
}));
const chatAt = vi.hoisted(() => ({ channel: "general", gone: new Set<string>(), at: "end" }));
vi.mock("./components/channelsPanel", () => ({
  currentChannel: () => chatAt.channel,
  channelGone: (_p: string, c: string) => chatAt.gone.has(c),
  moveTo: (_p: string, c: string) => { closeThreadList(); chatAt.channel = c; },
}));
vi.mock("./components/chatView", () => ({
  readingPlace: () => chatAt.at,
  readAt: vi.fn((_p: string, at: string) => { chatAt.at = at; }),
}));
import { closeThreadList, dropThread, listThreads, newChatShown, openThread, setThread, showNewChat, threadsListed } from "./threadOpen";
import { canGoBack, canGoForward, goBack, goForward, notePlace } from "./nav";
import { forgetLeftBoard, landOn, openBead } from "./board";
import { openChatTask } from "./components/chatTaskPanel";
import { readAt } from "./components/chatView";

// Each `go` below is a turn of its own, as a click is.
const sameTurn = queueMicrotask;
beforeEach(() => void vi.stubGlobal("queueMicrotask", (fn: () => void) => fn()));
afterEach(() => void vi.unstubAllGlobals());
const go = (fn: () => void) => { fn(); notePlace(); };

it("goes back from a message opened on the Board to the Board with that card still open", () => {
  go(() => { app.state.view = "board"; });
  go(() => { board.task = "t1"; });
  // Opening the card's message switches to Chat; leaving the Board stops it and its card.
  go(() => { app.state.view = "chat"; board.task = null; });
  expect(goBack()).toBe(true);
  expect(app.state.view).toBe("board");
  expect(landOn).toHaveBeenCalledWith("t1", false, null, expect.any(Function));
  // The Board lists its tasks and opens the card: the restore arrives.
  go(() => { board.task = "t1"; });
  expect(goBack()).toBe(true);
  expect(board.task).toBeNull();
  notePlace();
  expect(goBack()).toBe(false);
});

it("drops the card it was going back to when the person goes elsewhere before it opens", () => {
  const start = () => {
    go(() => { app.state.mode = { kind: "view" }; app.state.selected = "a"; app.state.view = "board"; board.task = null; chatPanel.task = null; });
    go(() => { board.task = "t1"; });
    go(() => { app.state.view = "chat"; board.task = null; });
    expect(goBack()).toBe(true);
    board.dropped = 0;
    // The Board draws again without its tasks.
    notePlace();
    expect(board.dropped).toBe(0);
  };
  start();
  expect(goBack()).toBe(true);
  expect(board.dropped).toBe(1);

  start();
  go(() => { app.state.mode = { kind: "settings" }; });
  expect(board.dropped).toBe(1);
  expect(canGoForward()).toBe(false);
});

it("goes back to the Board with the label it was narrowed to", () => {
  go(() => { app.state.mode = { kind: "view" }; app.state.selected = "a"; app.state.view = "board"; board.task = null; board.label = null; chatPanel.task = null; });
  go(() => { board.label = "voice"; });
  go(() => { app.state.view = "chat"; board.label = null; });
  expect(goBack()).toBe(true);
  expect(board.label).toBe("voice");
  expect(goBack()).toBe(true);
  expect(board.label).toBeNull();
});

it("goes back to another project's Board as it was then, not as it was last left", () => {
  go(() => { app.state.mode = { kind: "view" }; app.state.selected = "a"; app.state.view = "board"; board.task = null; board.label = null; chatPanel.task = null; });
  go(() => { app.state.selected = "b"; });
  vi.mocked(forgetLeftBoard).mockClear();
  app.select.mockClear();
  expect(goBack()).toBe(true);
  expect(forgetLeftBoard).toHaveBeenCalledWith("a");
  expect(vi.mocked(forgetLeftBoard).mock.invocationCallOrder[0]).toBeLessThan(app.select.mock.invocationCallOrder[0]);
});

it("goes back across projects and reopens a task beside Chat", () => {
  go(() => { app.state.selected = "a"; app.state.view = "chat"; board.task = null; chatPanel.task = null; });
  go(() => { chatPanel.task = "t9"; });
  go(() => { app.state.selected = "b"; chatPanel.task = null; });
  expect(goBack()).toBe(true);
  expect(app.select).toHaveBeenLastCalledWith("a");
  expect(openChatTask).toHaveBeenLastCalledWith("a", "t9", null);
});

it("goes back out of Settings, and opens a card on a Board already showing", () => {
  go(() => { app.state.selected = "a"; app.state.view = "board"; board.task = "t2"; chatPanel.task = null; });
  go(() => { board.task = "t3"; });
  expect(goBack()).toBe(true);
  expect(openBead).toHaveBeenLastCalledWith("t2");
  notePlace();
  go(() => { app.state.mode = { kind: "settings" }; });
  go(() => { app.state.mode = { kind: "view" }; });
  expect(goBack()).toBe(true);
  expect(app.state.mode.kind).toBe("settings");
});

it("going back to Chat with no task beside it closes the one open now", () => {
  go(() => { app.state.mode = { kind: "view" }; app.state.selected = "a"; app.state.view = "chat"; board.task = null; chatPanel.task = null; });
  go(() => { chatPanel.task = "t4"; });
  expect(goBack()).toBe(true);
  expect(chatPanel.task).toBeNull();
});

it("restores a task over Library and then returns to the same Library without the task", () => {
  go(() => { app.state.mode = { kind: "view" }; app.state.selected = "a"; app.state.view = "library"; board.task = null; chatPanel.task = null; });
  go(() => { chatPanel.task = "t5"; });
  go(() => { app.state.view = "memory"; chatPanel.task = null; });
  expect(goBack()).toBe(true);
  expect(app.state.view).toBe("library");
  expect(openChatTask).toHaveBeenLastCalledWith("a", "t5", null);
  notePlace();
  expect(goBack()).toBe(true);
  expect(app.state.view).toBe("library");
  expect(chatPanel.task).toBeNull();
});

it("goes back to Settings in the project it was opened from", () => {
  go(() => { app.state.selected = "a"; app.state.view = "chat"; app.state.mode = { kind: "settings" }; board.task = null; chatPanel.task = null; });
  // ⌘2 from Settings: project b's view.
  go(() => { app.state.selected = "b"; app.state.mode = { kind: "view" }; });
  app.select.mockClear();
  expect(goBack()).toBe(true);
  expect(app.select).toHaveBeenCalledWith("a");
  expect(app.state).toMatchObject({ selected: "a", mode: { kind: "settings" } });
});

it("goes back from a person's inbox to their page", () => {
  go(() => { app.state.selected = "a"; app.state.view = "chat"; board.task = null; chatPanel.task = null; app.state.mode = { kind: "people", person: "id:ana" } as { kind: string }; });
  go(() => { app.state.mode = { kind: "people", person: "id:ana", inbox: true } as { kind: string }; });
  go(() => { app.state.mode = { kind: "people" }; });
  expect(goBack()).toBe(true);
  expect(app.setMode).toHaveBeenLastCalledWith({ kind: "people", person: "id:ana", inbox: true });
  notePlace();
  expect(goBack()).toBe(true);
  expect(app.setMode).toHaveBeenLastCalledWith({ kind: "people", person: "id:ana" });
});

it("goes back from a person's page to the one before, then to People", () => {
  go(() => { app.state.selected = "a"; app.state.view = "chat"; board.task = null; chatPanel.task = null; app.state.mode = { kind: "people" }; });
  go(() => { app.state.mode = { kind: "people", person: "id:ana" } as { kind: string }; });
  go(() => { app.state.mode = { kind: "people", person: "you" } as { kind: string }; });
  expect(goBack()).toBe(true);
  expect(app.setMode).toHaveBeenLastCalledWith({ kind: "people", person: "id:ana" });
  notePlace();
  expect(goBack()).toBe(true);
  expect(app.setMode).toHaveBeenLastCalledWith({ kind: "people" });
});

it("goes back through a channel, its thread, a linked task and that task's epic, and forward again", () => {
  go(() => { app.state.mode = { kind: "view" }; app.state.selected = "a"; app.state.view = "chat"; board.task = null; chatPanel.task = null; dropThread(); chatAt.channel = "general"; });
  go(() => { chatAt.channel = "launch"; chatAt.at = "m7"; });
  go(() => { setThread("a", "m7"); });
  go(() => { chatPanel.task = "t1"; });
  go(() => { board.task = "t1"; });
  // The epic opens in the same panel.
  go(() => { board.task = "e1"; });
  expect(canGoForward()).toBe(false);

  expect(goBack()).toBe(true);
  expect(openChatTask).toHaveBeenLastCalledWith("a", "t1", null);
  go(() => { board.task = "t1"; });
  chatAt.at = "scrolled on";
  expect(goBack()).toBe(true);
  expect(chatPanel.task).toBeNull();
  expect(openThread("a")?.root).toBe("m7");
  go(() => { board.task = null; });
  expect(goBack()).toBe(true);
  expect(openThread("a")).toBeNull();
  expect(chatAt).toMatchObject({ channel: "launch", at: "m7" });
  notePlace();

  expect(goForward()).toBe(true);
  expect(openThread("a")?.root).toBe("m7");
  notePlace();
  expect(goBack()).toBe(true);
  notePlace();
  expect(goBack()).toBe(true);
  expect(chatAt.channel).toBe("general");
  notePlace();
  // A channel that was removed since is passed over, with its thread.
  chatAt.gone.add("launch");
  expect(canGoForward()).toBe(false);
  expect(goForward()).toBe(false);
  chatAt.gone.clear();
  expect(canGoForward()).toBe(true);
  expect(canGoBack()).toBe(true);
});

it("goes back from New chat to the channel it was opened from, and forward to New chat from the Board too", () => {
  go(() => { app.state.mode = { kind: "view" }; app.state.selected = "a"; app.state.view = "chat"; board.task = null; chatPanel.task = null; closeThreadList(); dropThread(); chatAt.channel = "general"; });
  go(() => { chatAt.channel = "launch"; });
  go(() => showNewChat("a"));
  go(() => { app.state.view = "board"; closeThreadList(); });
  vi.mocked(readAt).mockClear();
  app.setView.mockClear();
  goBack();
  expect([app.state.view, newChatShown("a"), chatAt.channel]).toEqual(["chat", true, "launch"]);
  // So showing Chat doesn't close the page again.
  expect(app.setView).toHaveBeenCalledWith("chat", true);
  expect(readAt).not.toHaveBeenCalled();
  goBack();
  expect([newChatShown("a"), chatAt.channel]).toEqual([false, "launch"]);
  goBack();
  expect(chatAt.channel).toBe("general");
  goForward();
  goForward();
  expect([newChatShown("a"), chatAt.channel]).toEqual([true, "launch"]);
  closeThreadList();
});

it("goes back from a thread opened in the Threads list to the list, then to the channel before it", () => {
  go(() => { app.state.view = "chat"; closeThreadList(); dropThread(); chatAt.channel = "launch"; chatAt.at = "m3"; });
  go(() => listThreads("a"));
  go(() => { chatAt.channel = "general"; setThread("a", "g1"); });
  vi.mocked(readAt).mockClear();
  expect(goBack()).toBe(true);
  expect([threadsListed("a"), openThread("a"), chatAt.channel]).toEqual([true, null, "launch"]);
  // Kept for the channel, which isn't on screen.
  expect(readAt).not.toHaveBeenCalled();
  notePlace();
  expect(goBack()).toBe(true);
  expect([threadsListed("a"), chatAt.channel]).toEqual([false, "launch"]);
  notePlace();
  // From another view the list is asked to stay.
  expect(goForward()).toBe(true);
  go(() => { app.state.view = "library"; closeThreadList(); });
  expect(goBack()).toBe(true);
  expect(threadsListed("a")).toBe(true);
  expect(app.setView).toHaveBeenLastCalledWith("chat", true);
});

it("passes over another project in the web app, which has one open at a time, but not one it only names", () => {
  const { projects } = app.state;
  const at = (id: string) => { app.state.selected = id; app.state.mode = { kind: "view" }; app.state.view = "chat"; };
  web.browserGuest = true;
  app.state.projects = [{ id: "a" }, { id: "b" }, { id: "mac", on_mac: true }];
  try {
    for (const id of ["a", "mac", "b"]) go(() => { at(id); app.state.joined = [{ room: id === "mac" ? "a" : id }]; });
    app.select.mockClear();
    expect(canGoBack()).toBe(true);
    goBack();
    expect(app.state.selected).toBe("mac");
    notePlace();
    // The one before it isn't open any more; the one after it is.
    goBack();
    expect(app.select).not.toHaveBeenCalledWith("a");
    goForward();
    expect(app.state.selected).toBe("b");
  } finally {
    web.browserGuest = false;
    app.state.projects = projects;
    app.state.joined = [];
  }
});

it("takes the draws of one click as one step, and a click that ends where it began as none", async () => {
  const reset = () => { app.state.mode = { kind: "view" }; app.state.selected = "a"; app.state.view = "chat"; board.task = null; chatPanel.task = null; closeThreadList(); dropThread(); chatAt.channel = "general"; };
  go(reset);
  go(() => { app.state.mode = { kind: "inbox" }; });
  vi.stubGlobal("queueMicrotask", sameTurn);
  // A label of a task over the Inbox: that project's Chat is drawn on the way to its Board.
  go(() => { app.state.mode = { kind: "view" }; });
  go(() => { app.state.selected = "b"; });
  go(() => { app.state.view = "board"; board.label = "size:S"; });
  await Promise.resolve();
  go(() => { app.state.view = "library"; board.label = null; });
  go(() => { app.state.view = "board"; board.label = "size:S"; });
  await Promise.resolve();
  expect(goBack()).toBe(true);
  expect([app.state.mode.kind, app.state.selected]).toEqual(["inbox", "a"]);
  await Promise.resolve();
  expect(goForward()).toBe(true);
  expect([app.state.mode.kind, app.state.selected, app.state.view, board.label]).toEqual(["view", "b", "board", "size:S"]);
  await Promise.resolve();
  board.label = null;
  go(reset);
});

it.each([["the Inbox", { kind: "inbox" }], ["the person's own inbox", { kind: "people", person: "you", inbox: true }]])("goes back to the task open over %s, then to it without the task", (_, inbox) => {
  go(() => { app.state.mode = { kind: "view" }; app.state.selected = "a"; app.state.view = "chat"; });
  go(() => { app.state.mode = inbox; });
  go(() => { chatPanel.inbox = { project: "b", id: "t9" }; });
  go(() => { app.state.mode = { kind: "settings" }; });
  goBack();
  expect([app.state.mode.kind, chatPanel.inbox]).toEqual([inbox.kind, { project: "b", id: "t9" }]);
  goBack();
  expect([app.state.mode, chatPanel.inbox]).toEqual([inbox, null]);
  goBack();
  expect([app.state.mode.kind, app.state.selected]).toEqual(["view", "a"]);
  goForward();
  goForward();
  expect(chatPanel.inbox).toEqual({ project: "b", id: "t9" });
  goBack();
  goBack();
});
