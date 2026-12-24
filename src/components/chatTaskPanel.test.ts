// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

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
  const comment = panel.querySelector<HTMLTextAreaElement>('[name="discussion"]')!;
  comment.value = "Half-written message";
  comment.dispatchEvent(new Event("input"));
  const again = chatTaskPanel(p)!;
  expect(again).toBe(panel);
  expect(again.querySelector<HTMLTextAreaElement>('[name="discussion"]')?.value).toBe("Half-written message");
  const replacement = beadChip(b.id, p.id);
  const conversation = document.createElement("main");
  conversation.className = "chat";
  conversation.append(replacement);
  document.body.replaceChildren(conversation, panel);
  panel.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-yes")!.click();
  await vi.waitFor(() => expect(chatTaskPanel(p)).toBeNull());
  expect(document.activeElement).toBe(replacement.querySelector("button"));
  expect(chat.beadIds.get(p.id)?.has(b.id)).toBe(true);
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
    expect(panel.querySelector('.card-discussion [name="discussion"]')).not.toBeNull();
    expect(app.call.mock.calls.some(([cmd])=>cmd === "bead_show")).toBe(false);
    expect(panel.textContent).toContain("Comments stay on the project owner");
  } finally {app.state.role = "host";}
});
