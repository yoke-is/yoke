// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const app = vi.hoisted(() => {
  const state = { role: "host", mode: { kind: "view" }, view: "chat", selected: "p", projects: [] as unknown[], status: new Map(), rooms: new Map(), beads: new Map() };
  return { call: vi.fn(), render: vi.fn(), setMode: vi.fn((mode: { kind: string }) => { state.mode = mode; }), inboxShown: () => state.mode.kind === "inbox", select: vi.fn((id: string) => { state.selected = id; }), setView: vi.fn((view: string) => { state.view = view; }), state };
});
vi.mock("../app", () => app);

const p = { id: "p", name: "Demo", folder: "/work", kitchen: { host: "local", name: "demo" } };
const task = { id: "demo-1", title: "A real task", status: "open", issue_type: "task", priority: 2, labels: ["size:S"], parent: null, dependencies: [], assignee: null, description: "Keep chat in place." };

afterEach(async () => {
  (await import("../board")).stopBoard();
  document.body.replaceChildren();
  app.state.view = "chat";
  app.state.mode = { kind: "view" };
  app.state.selected = p.id;
  localStorage.clear();
  vi.clearAllMocks();
  vi.resetModules();
});

it("opens a same-project task over Library and clears it on view change", async () => {
  const { beadChip } = await import("./beadChip");
  const { chatTaskPanel } = await import("./chatTaskPanel");
  app.state.projects = [p];
  app.state.view = "library";
  app.call.mockImplementation(async cmd => cmd === "beads_list" ? [task] : cmd === "bead_show" ? { bead: task, comments: [] } : null);
  const pill = beadChip(task.id, p.id);
  document.body.append(pill);
  pill.querySelector<HTMLButtonElement>("button")!.click();
  expect(app.setView).not.toHaveBeenCalled();
  const panel = chatTaskPanel(p)!;
  document.body.append(panel);
  await vi.waitFor(() => expect(panel.querySelector(".drawer")).not.toBeNull());
  app.state.view = "chat";
  expect(chatTaskPanel(p)).toBeNull();
});

it("opens another project's task on its Board from a project's view", async () => {
  const { beadChip } = await import("./beadChip");
  const other = { ...p, id: "q" };
  app.state.projects = [p, other];
  const pill = beadChip(task.id, other.id);
  pill.querySelector<HTMLButtonElement>("button")!.click();
  expect(app.select).toHaveBeenCalledExactlyOnceWith(other.id);
  expect(app.setView).toHaveBeenCalledExactlyOnceWith("board");
});

it.each(["task", "epic"])("opens a canonical %s pill alongside Chat, using the Board drawer without changing views", async kind => {
  const { beadChip } = await import("./beadChip");
  const { chat, noteBeads } = await import("../chat");
  const b = { ...task, issue_type: kind };
  app.state.projects = [p];
  app.call.mockImplementation(async cmd => cmd === "beads_list" ? [b] : cmd === "bead_show" ? {bead:b,comments:[]} : null);
  noteBeads(p.id, [b] as never);
  const pill = beadChip(b.id, p.id);
  document.body.append(pill);
  pill.querySelector<HTMLButtonElement>("button")!.click();
  expect(app.setView).not.toHaveBeenCalled();
  const { chatTaskPanel } = await import("./chatTaskPanel");
  const panel = chatTaskPanel(p)!;
  expect(panel).not.toBeNull();
  document.body.append(panel);
  await vi.waitFor(() => expect(panel.querySelector<HTMLTextAreaElement>('[name="title"]')?.value).toBe(b.title));
  expect(panel.querySelector(".drawer")).not.toBeNull();
  expect(panel.querySelector(".board-main")).toBeNull();
  expect(app.call).toHaveBeenCalledWith("bead_show", {id:p.id,bead:b.id});
  const comment = panel.querySelector<TextBox>(".task-compose .vc-text")!;
  comment.value = "Half-written message";
  comment.dispatchEvent(new Event("input"));
  const again = chatTaskPanel(p)!;
  expect(again).toBe(panel);
  expect(again.querySelector<TextBox>(".task-compose .vc-text")?.value).toBe("Half-written message");
  const replacement = beadChip(b.id, p.id);
  const conversation = document.createElement("main");
  conversation.className = "chat";
  conversation.append(replacement);
  document.body.replaceChildren(conversation, panel);
  panel.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(chatTaskPanel(p)).toBeNull());
  expect(document.activeElement).toBe(replacement.querySelector("button"));
  expect(chat.beadIds.get(p.id)?.has(b.id)).toBe(true);
});

it.each(["agent-chat-log", null])("gives focus back in the panel the task was opened from (%s), where another copy of its message comes first", async (from) => {
  const { beadChip } = await import("./beadChip");
  const { chatTaskPanel } = await import("./chatTaskPanel");
  app.state.projects = [p];
  app.call.mockImplementation(async cmd => cmd === "beads_list" ? [task] : cmd === "bead_show" ? { bead: task, comments: [] } : null);
  // The same question in the chat and in the agent log, drawn anew each time; the one it was opened from is last.
  const draw = () => [from ? null : "agent-chat-log", from].map((name) => {
    const place = document.createElement(name ? "aside" : "main");
    if (name) place.dataset.panel = name;
    const message = document.createElement("div");
    message.dataset.msg = "ask-1";
    message.append(beadChip(task.id, p.id));
    place.append(message);
    return place;
  });
  const pillIn = (places: HTMLElement[]) => places[1].querySelector("button")!;
  const before = draw();
  document.body.append(...before);
  pillIn(before).click();
  const panel = chatTaskPanel(p)!;
  document.body.append(panel);
  await vi.waitFor(() => expect(panel.querySelector(".drawer button.close")).not.toBeNull());
  const after = draw();
  document.body.replaceChildren(...after, panel);
  panel.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(chatTaskPanel(p)).toBeNull());
  expect(document.activeElement).toBe(pillIn(after));
});

it("opens the task again when the panel comes back after the agent chat log replaced it", async () => {
  const { openChatTask, chatTaskPanel } = await import("./chatTaskPanel");
  const { stopBoard } = await import("../board");
  app.state.role = "host";
  app.state.projects = [p];
  app.call.mockImplementation(async cmd => cmd === "beads_list" ? [task] : cmd === "bead_show" ? {bead:task,comments:[]} : null);
  openChatTask(p.id, task.id, null);
  const first = chatTaskPanel(p)!;
  document.body.append(first);
  await vi.waitFor(() => expect(first.querySelector(".drawer h2, .drawer [name=title]")).not.toBeNull());
  // The log takes the right-hand column, so the window stops the panel's Board.
  first.remove();
  stopBoard();
  const back = chatTaskPanel(p)!;
  document.body.append(back);
  await vi.waitFor(() => expect(back.querySelector<HTMLTextAreaElement>('[name="title"]')?.value).toBe(task.title));
  expect(back.querySelector(".drawer button.close")).not.toBeNull();
});

it("keeps a failed task read closable and clears the request when its project changes", async () => {
  const { openChatTask, chatTaskPanel } = await import("./chatTaskPanel");
  app.state.projects = [p];
  app.call.mockImplementation(async cmd => {
    if (cmd === "beads_list") return [task];
    throw {kind:"failed",message:"Task read unavailable"};
  });
  openChatTask(p.id, task.id, null);
  const panel = chatTaskPanel(p)!;
  document.body.append(panel);
  await vi.waitFor(() => expect(panel.textContent).toContain("Task read unavailable"));
  expect(panel.querySelector(".drawer button.close")).not.toBeNull();
  app.state.selected = "other";
  expect(chatTaskPanel({...p,id:"other"})).toBeNull();
  app.state.selected = p.id;
  expect(chatTaskPanel(p)).toBeNull();
});

it("uses the room snapshot for a guest and keeps its details read-only", async () => {
  const { openChatTask, chatTaskPanel } = await import("./chatTaskPanel");
  app.state.role = "guest";
  app.state.projects = [p];
  app.call.mockImplementation(async cmd => cmd === "beads_list" ? [task] : null);
  try {
    openChatTask(p.id,task.id,null);
    const panel = chatTaskPanel(p)!;
    document.body.append(panel);
    await vi.waitFor(() => expect(panel.querySelector(".drawer h2")?.textContent).toBe(task.title));
    expect(panel.querySelector('[name="title"], [name="comment"]')).toBeNull();
    // Writing about it goes through the chat, as any message of theirs does.
    expect(panel.querySelector(".task-compose .vc-text")).not.toBeNull();
    expect(app.call.mock.calls.some(([cmd])=>cmd === "bead_show")).toBe(false);
    expect(panel.textContent).toContain("Comments stay on the project owner");
  } finally {app.state.role = "host";}
});

/** The Inbox with a task of project q open over it, while p is the project selected. */
async function overInbox(b: Record<string, unknown>, comments: unknown[] = []) {
  const { openInboxTask, inboxTaskPanel } = await import("./chatTaskPanel");
  const q = { ...p, id: "q", name: "Atlas" };
  app.state.projects = [p, q];
  app.state.mode = { kind: "inbox" };
  app.call.mockImplementation(async (cmd) => (cmd === "beads_list" ? [b] : cmd === "bead_show" ? { bead: b, comments } : cmd === "bead_write" ? "Robin" : null));
  openInboxTask("q", String(b.id), null);
  const panel = inboxTaskPanel()!;
  document.body.append(panel);
  await vi.waitFor(() => expect(panel.querySelector<HTMLTextAreaElement>('[name="title"]')?.value).toBe(b.title));
  return { panel, inboxTaskPanel };
}

it("opens another project's task over the Inbox, which stays the page, and closes back to its row", async () => {
  const { panel, inboxTaskPanel } = await overInbox(task);
  const { opensInboxTask, chatTaskRequest } = await import("./chatTaskPanel");
  expect(app.call).toHaveBeenCalledWith("bead_show", { id: "q", bead: task.id });
  expect(panel.querySelector(".card-discussion")).not.toBeNull();
  expect(panel.querySelector(".task-compose .vc-text")).not.toBeNull();
  expect([app.state.mode.kind, app.state.selected, app.select.mock.calls, app.setView.mock.calls]).toEqual(["inbox", "p", [], []]);
  // It belongs to the Inbox alone.
  expect([chatTaskRequest("p"), chatTaskRequest("q")]).toEqual([null, null]);
  const row = opensInboxTask(document.createElement("button"), "q", task.id);
  document.body.append(row);
  panel.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(inboxTaskPanel()).toBeNull());
  expect(document.activeElement).toBe(row);
});

it("shows what a blocked task needs above its description, labelled needs-you or not, and approving it there settles its news", async () => {
  const { addTaskNews, readTaskNews } = await import("../taskNews");
  addTaskNews("q", [{ change: { id: "demo-1", title: "A real task", to: "blocked" }, why: "accountable" }], 1);
  const note = { author: "vale", text: "Unblock: approve the new price.", created_at: "2026-12-17T10:00:00Z" };
  const { panel } = await overInbox({ ...task, status: "blocked" }, [note]);
  const parts = () => [...panel.querySelector(".task-meta")!.children].map((el) => (el.matches(".unblock") ? "needs" : el.getAttribute("data-task-section"))).filter((x) => x === "needs" || x === "description");
  await vi.waitFor(() => expect(parts()).toEqual(["needs", "description"]));
  expect(panel.querySelector(".unblock")!.textContent).toContain("approve the new price");
  expect(readTaskNews()).toHaveLength(1);
  const chat = await import("../chat");
  const told = vi.spyOn(chat, "tellConcierge").mockResolvedValue(true);
  panel.querySelector<HTMLButtonElement>(".unblock .approve")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("bead_write", { id: "q", bead: "demo-1", write: { kind: "comment", text: "Approved. Go ahead." } }));
  await vi.waitFor(() => expect(readTaskNews()).toEqual([]));
  told.mockRestore();
});

it("approving over the Inbox in a project with no agents settles its news, with nobody to tell", async () => {
  const { addTaskNews, readTaskNews } = await import("../taskNews");
  addTaskNews("q", [{ change: { id: "demo-1", title: "A real task", to: "blocked" }, why: "accountable" }], 1);
  app.state.status.set("q", { agents: [], without_agents: true });
  const told = vi.spyOn(await import("../chat"), "tellConcierge");
  const note = { author: "vale", text: "Unblock: approve the new price.", created_at: "2026-12-17T10:00:00Z" };
  try {
    const { panel } = await overInbox({ ...task, status: "blocked" }, [note]);
    await vi.waitFor(() => expect(panel.querySelector(".unblock .approve")).not.toBeNull());
    panel.querySelector<HTMLButtonElement>(".unblock .approve")!.click();
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("bead_write", { id: "q", bead: "demo-1", write: { kind: "comment", text: "Approved. Go ahead." } }));
    await vi.waitFor(() => expect(readTaskNews()).toEqual([]));
    expect(told).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("couldn't tell the Concierge");
  } finally {
    told.mockRestore();
    app.state.status.clear();
  }
});

it("opening an agent's session from an Inbox task leaves the Inbox for that project's chat", async () => {
  app.state.status.set("q", { agents: [{ name: "vale", role: "eng" }] });
  const live = await import("./liveView");
  const open = vi.spyOn(live, "openLive").mockImplementation(() => {});
  try {
    const { panel } = await overInbox({ ...task, status: "in_progress", assignee: "vale" });
    const session = () => [...panel.querySelectorAll<HTMLButtonElement>(".task-session button")].find((b) => b.textContent === "Open vale's session");
    await vi.waitFor(() => expect(session()).toBeDefined());
    session()!.click();
    expect([app.state.mode.kind, app.state.selected, app.state.view]).toEqual(["view", "q", "chat"]);
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "q" }), "vale");
  } finally {
    open.mockRestore();
    app.state.status.clear();
  }
});

it.each(["closed", "left open in the chat"])("pressing an agent's @name in an Inbox task leaves the Inbox, where no panel shows, and opens the agent's, %s before", async (before) => {
  const { chat } = await import("../chat");
  app.state.status.set("q", { agents: [{ name: "vale", role: "eng", state: "idle", backend: "claude" }] });
  chat.threads.set("q", [{ type: "sent", id: "01MADQTHXVTZV6469905F58PJ6", at: 1, text: "re: demo-1 could @vale look?", to: "q", label: "vale", cook: "vale" }] as never);
  try {
    const { panel } = await overInbox(task);
    const { agentPanelFor, openAgentPanel, closeSidePanels } = await import("./agentPanel");
    closeSidePanels("q");
    if (before !== "closed") {
      app.state.selected = "q";
      openAgentPanel({ ...p, id: "q", name: "Atlas" }, "vale");
      expect(agentPanelFor("q")).toMatchObject({ project: "q", cook: "vale" });
    }
    const pill = () => panel.querySelector<HTMLButtonElement>(".discussion-list .text button.agent-pill");
    await vi.waitFor(() => expect(pill()?.textContent).toBe("@vale"));
    pill()!.click();
    expect([app.state.mode.kind, app.state.selected]).toEqual(["view", "q"]);
    expect(agentPanelFor("q")).toMatchObject({ project: "q", cook: "vale" });
  } finally {
    chat.threads.delete("q");
    app.state.status.clear();
  }
});

/** A task that asks to merge PR #50, whose state GitHub gives as `state`; an error when it can't be read. */
const asksMerge = { ...task, status: "blocked", labels: ["needs-you"] };
const mergeNote = { author: "vale", text: "Unblock: approve merging PR #50.", created_at: "2026-12-17T10:00:00Z" };
const github = (state: string | Error) => {
  const rest = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd, ...args) => {
    if (cmd !== "pull_request") return rest(cmd, ...args);
    if (state instanceof Error) throw state;
    return { repo: "a/b", state };
  });
};
/** Press the task's one approval step, and what the card it opens offers once GitHub has answered. */
async function review(panel: HTMLElement) {
  const { inboxCardOverlay } = await import("./inboxCard");
  await vi.waitFor(() => expect(panel.querySelector(".unblock .approve")).not.toBeNull());
  const steps = [...panel.querySelectorAll<HTMLButtonElement>(".unblock button.approve")];
  expect(steps.map((b) => b.textContent)).toEqual(["Review"]);
  steps[0].click();
  const words = () => inboxCardOverlay()?.textContent ?? "";
  await vi.waitFor(() => expect(words()).toContain("approve merging PR #50"));
  await vi.waitFor(() => expect(words()).not.toMatch(/checking/i));
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "bead_write")).toEqual([]);
  return inboxCardOverlay()!;
}

it.each<[string, string | Error, string | undefined]>([
  ["open", "open", "Approve merge #50"],
  ["closed", "closed", undefined],
  ["not read from GitHub", new Error("offline"), undefined],
])("a task outside the Inbox leaves approving a merge to Review, with its pull request %s", async (_, state, offered) => {
  const { openChatTask, chatTaskPanel } = await import("./chatTaskPanel");
  app.state.projects = [p];
  app.call.mockImplementation(async (cmd) => (cmd === "beads_list" ? [asksMerge] : cmd === "bead_show" ? { bead: asksMerge, comments: [mergeNote] } : null));
  github(state);
  openChatTask(p.id, task.id, null);
  const panel = chatTaskPanel(p)!;
  document.body.append(panel);
  const card = await review(panel);
  expect(app.state.mode.kind).toBe("inbox");
  expect(card.querySelector(".approve")?.textContent).toBe(offered);
});

it("Review in a task over the Inbox opens the same card there, and approving settles its news", async () => {
  const { addTaskNews, readTaskNews } = await import("../taskNews");
  addTaskNews("q", [{ change: { id: "demo-1", title: "A real task", to: "blocked" }, why: "accountable" }], 1);
  const told = vi.spyOn(await import("../chat"), "tellConcierge").mockResolvedValue(true);
  const { panel } = await overInbox(asksMerge, [mergeNote]);
  github("open");
  const card = await review(panel);
  // The Inbox stays as it was, not narrowed to the task's project.
  expect(app.setMode).not.toHaveBeenCalled();
  card.querySelector<HTMLButtonElement>(".approve")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("bead_write", { id: "q", bead: "demo-1", write: { kind: "comment", text: "Approved. Go ahead." } }));
  await vi.waitFor(() => expect(readTaskNews()).toEqual([]));
  told.mockRestore();
});

it("a message link in an Inbox task leaves the Inbox for that project's chat", async () => {
  const { chat } = await import("../chat");
  chat.threads.set("q", [{ type: "sent", id: "01MADQTHXVTZV6469905F58PJ6", at: 1, text: "re: demo-1 which price?", to: "q", label: "AD" }] as never);
  const { panel, inboxTaskPanel } = await overInbox(task);
  await vi.waitFor(() => expect(panel.querySelector(".discussion-list [data-msg] .msg-pill, .discussion-list .msg-pill")).not.toBeNull());
  const pill = panel.querySelector<HTMLElement>(".discussion-list .msg-pill")!;
  (pill.matches("button") ? pill : pill.querySelector("button") ?? pill).click();
  expect([app.state.mode.kind, app.state.selected, app.state.view]).toEqual(["view", "q", "chat"]);
  expect(inboxTaskPanel()).toBeNull();
  chat.threads.delete("q");
});

it("a link in an Inbox task to a message that can't be shown says why, and the Inbox and the task stay", async () => {
  const { chat } = await import("../chat");
  chat.threads.set("q", []);
  const { panel, inboxTaskPanel } = await overInbox({ ...task, description: "Asked in msg-01MADQTHXVTZV6469905F58PJ6." });
  await vi.waitFor(() => expect(panel.querySelector(".desc .msg-pill")).not.toBeNull());
  panel.querySelector<HTMLButtonElement>(".desc .msg-pill")!.click();
  expect(document.querySelector(".toast")?.textContent).toBe("That message isn't in this chat, or it's in a channel you can't see.");
  expect([app.state.mode.kind, app.state.selected, inboxTaskPanel()]).toEqual(["inbox", "p", panel]);
  chat.threads.delete("q");
});

it.each([
  ["a message in the chat", "1", null],
  ["a deleted message", "2", "That message was deleted."],
  ["a message in a channel the person can't read", "3", "That message isn't in this chat, or it's in a channel you can't see."],
])("pressing %s in a task leaves the task only for one it can show", async (_, last, why) => {
  const id = (n: string) => `01MB000000000000000000000${n}`;
  const { openChatTask, chatTaskPanel } = await import("./chatTaskPanel");
  const { chat } = await import("../chat");
  const linked = { ...task, description: `Asked in msg-${id(last)}.` };
  app.call.mockImplementation(async cmd => cmd === "beads_list" ? [linked] : null);
  const secret = { room: p.id, admitted: true, access: "collaborator", outbox: [], channels: { channels: [{ id: "general", name: "General", at: 0 }], placed: { [id("3")]: "c-secret" } } };
  Object.assign(app.state, { role: "guest", projects: [p], joined: [secret] });
  chat.threads.set(p.id, [
    ...["1", "2", "3"].map((n, i) => ({ type: "sent", id: id(n), at: i, text: "Hello", to: p.id, label: "AD" })),
    { type: "cancelled", id: id("2"), at: 9, deleted: true },
  ] as never);
  try {
    openChatTask(p.id, task.id, null);
    const panel = chatTaskPanel(p)!;
    document.body.append(panel);
    await vi.waitFor(() => expect(panel.querySelector(".desc .msg-pill")).not.toBeNull());
    panel.querySelector<HTMLButtonElement>(".desc .msg-pill")!.click();
    expect(document.querySelector(".toast")?.textContent ?? null).toBe(why);
    expect(chatTaskPanel(p)).toBe(why ? panel : null);
  } finally { Object.assign(app.state, { role: "host", joined: [] }); }
});
