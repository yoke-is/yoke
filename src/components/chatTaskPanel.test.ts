// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const app = vi.hoisted(() => {
  const state = { role: "host", mode: { kind: "view" }, view: "chat", selected: "p", projects: [] as unknown[], status: new Map(), rooms: new Map(), beads: new Map() };
  return { call: vi.fn(), render: vi.fn(), select: vi.fn((id: string) => { state.selected = id; }), setView: vi.fn((view: string) => { state.view = view; }), state };
});
vi.mock("../app", () => app);

const p = { id: "p", name: "Demo", folder: "/work", kitchen: { host: "local", name: "demo" } };
const task = { id: "demo-1", title: "A real task", status: "open", issue_type: "task", priority: 2, labels: ["size:S"], parent: null, dependencies: [], assignee: null, description: "Keep chat in place." };

afterEach(async () => {
  (await import("../board")).stopBoard();
  document.body.replaceChildren();
  app.state.view = "chat";
  app.state.selected = p.id;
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

it("still navigates an explicitly selected other project's task to its Board", async () => {
  const { beadChip } = await import("./beadChip");
  const other = { ...p, id: "q" };
  app.state.projects = [p, other];
  const beforeOpen = () => app.select(other.id);
  const pill = beadChip(task.id, other.id, { beforeOpen });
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
