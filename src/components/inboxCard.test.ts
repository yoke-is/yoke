// @vitest-environment happy-dom
import { onUsed } from "../called";
import { beforeEach, expect, it, vi } from "vitest";
import type { BeadDetail } from "../boardLogic";
import { decodeReply } from "../replyLogic";

const app = vi.hoisted(() => ({
  state: { role: "host", projects: [{ id: "p", name: "Yoke", chief: "AD", kitchen: { host: "local" } }], mode: { kind: "inbox" }, status: new Map<string, unknown>() },
  call: vi.fn(),
  render: vi.fn(),
  select: vi.fn(),
  setMode: vi.fn(),
  setView: vi.fn(),
  inboxShown: vi.fn(() => app.state.mode.kind === "inbox"),
}));
vi.mock("../app", () => app);
const chat = vi.hoisted(() => ({
  sendMessage: vi.fn(async (..._a: unknown[]) => true),
  tellConcierge: vi.fn(async (..._a: unknown[]) => true),
  sendToLead: vi.fn(async (..._a: unknown[]) => true),
  threadTurns: vi.fn((_id: string): unknown[] => []),
  chat: { sendError: new Map<string, string>(), threads: new Map<string, unknown[]>() },
}));
vi.mock("../chat", () => chat);
const channels = vi.hoisted(() => ({
  channelOfMessage: vi.fn(async (_p: string, _key: string): Promise<string | null> => "general"),
  forChosenPeople: vi.fn((_p: string, _id: string) => false),
  showChannel: vi.fn(),
}));
vi.mock("./channelsPanel", () => channels);
const chatView = vi.hoisted(() => ({ showInChat: vi.fn(), chatTurns: vi.fn() }));
vi.mock("./chatView", () => chatView);
const arrival = vi.hoisted(() => ({ leaveInboxFor: vi.fn() }));
vi.mock("./inboxArrival", () => arrival);

const detail: BeadDetail = {
  bead: { id: "yoke-9", title: "Merge the release", status: "open", priority: 1, issue_type: "task", labels: ["needs-you"], assignee: "vale", dependencies: [] } as unknown as BeadDetail["bead"],
  comments: [{ author: "vale", text: "Unblock: approve merging the release PR.\n", created_at: "2026-12-17T10:00:00Z" }] as BeadDetail["comments"],
};

beforeEach(() => {
  arrival.leaveInboxFor.mockReset();
  chatView.showInChat.mockReset();
  app.call.mockReset();
  app.render.mockReset();
  app.select.mockReset();
  app.setMode.mockReset();
  app.setView.mockReset();
  chat.sendMessage.mockClear();
  chat.tellConcierge.mockClear();
  chat.sendToLead.mockReset();
  chat.sendToLead.mockResolvedValue(true);
  chat.threadTurns.mockReset();
  chat.threadTurns.mockReturnValue([]);
  chatView.chatTurns.mockReset();
  chatView.chatTurns.mockImplementation((p: { id: string }) => (chat.threadTurns as (id: string) => unknown)(p.id));
  channels.channelOfMessage.mockReset();
  channels.channelOfMessage.mockResolvedValue("general");
  channels.forChosenPeople.mockReset();
  channels.forChosenPeople.mockReturnValue(false);
  channels.showChannel.mockReset();
});

it("approves a question from an answer to the host's iMessage with a quote that names it, so it stays private", async () => {
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const ask = (key: string) => ({ kind: "ask" as const, item: { project: "p", projectName: "Yoke", key, at: 1, who: "vale", asker: "vale", text: "Shall I offer the secret price?" }, discuss: vi.fn() });
  chat.chat.threads.set("p", [
    { type: "sent", id: "i1", at: 1, to: "p", label: "AD", text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nOffer it?' },
    { type: "sent", id: "m1", at: 2, to: "p", label: "AD", text: "Offer it?" },
    { type: "agent_chat", id: "a1", at: 3, from: { name: "vale", project: "p" }, to: { name: "you", project: "p" }, reply_to: "i1", text: "Shall I offer the secret price?" },
    { type: "reply", id: "i1", at: 4, file: "i1.md", seq: null, is_final: true, text: "Shall I offer the secret price?" },
  ]);
  for (const [key, quoted] of [["i1#0", "i1"], ["a1", "a1"], ["m1#0", undefined]] as const) {
    chat.sendMessage.mockClear();
    openInboxCard(ask(key));
    expect((await shown()).querySelector("[data-host-only]") !== null).toBe(quoted !== undefined);
    expect(await approve(ask(key))).toBe(true);
    const ref = decodeReply(chat.sendMessage.mock.calls[0][2] as string | undefined);
    expect(ref?.id).toBe(quoted);
    // The quote leads to the answer itself, not to the message it answers.
    if (quoted === "i1") expect(ref!.source).toBe("reply|i1|i1.md");
    closeInboxCard();
  }
  chat.chat.threads.clear();
});

it("sends what is said in a card about the host's iMessage with its id, there and when moved to the chat", async () => {
  const { openInboxCard, closeInboxCard, sendInCard, takeToChat } = await import("./inboxCard");
  chat.chat.threads.set("p", [{ type: "sent", id: "i1", at: 1, to: "p", label: "AD", text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nOffer it?' }]);
  const source = { kind: "ask" as const, item: { project: "p", projectName: "Yoke", key: "i1#0", at: 1, who: "vale", text: "Shall I offer the secret price?" }, discuss: vi.fn() };
  openInboxCard(source);
  buttonNamed(await shown(), "Discuss")!.click();
  expect(await sendInCard(source, "Not yet")).toBe(true);
  const context = chat.sendToLead.mock.calls[0][2] as string;
  expect(context).toContain("i1#0");
  chat.threadTurns.mockReturnValue([{ id: "q1", at: 2, text: "Not yet", to: "p", label: "AD", replies: [], answered: true, author: { role: "host", name: "You" }, context }]);
  openInboxCard(source);
  buttonNamed(await shown(), "Discuss")!.click();
  const move = buttonNamed(await shown(), "Take it to the main chat")!;
  expect(move.title).toContain("only you see it");
  chat.sendToLead.mockClear();
  expect(await takeToChat(source)).toBe(true);
  expect(chat.sendToLead.mock.calls[0][2]).toContain("i1#0");
  closeInboxCard();
  chat.chat.threads.clear();
});

it("approves a question in the channel it was asked in, and sends nothing when that can't be read", async () => {
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const a = { kind: "ask" as const, item: { project: "p", projectName: "Yoke", key: "q1#2", at: 1, who: "vale", asker: "vale", text: "Shall I offer the secret price?" }, discuss: vi.fn() };
  channels.channelOfMessage.mockResolvedValueOnce("c1");
  openInboxCard(a);
  expect(await approve(a)).toBe(true);
  expect(channels.channelOfMessage).toHaveBeenCalledWith("p", "q1#2");
  expect(chat.sendMessage.mock.calls[0].at(-1)).toBe("c1");
  closeInboxCard();
  chat.sendMessage.mockClear();
  channels.channelOfMessage.mockResolvedValueOnce(null);
  openInboxCard(a);
  expect(await approve(a)).toBe(false);
  expect(chat.sendMessage).not.toHaveBeenCalled();
  expect((await shown()).textContent).toContain("The approval wasn't sent.");
  closeInboxCard();
});

const shown = async () => {
  const { inboxCardOverlay } = await import("./inboxCard");
  return inboxCardOverlay()!;
};
const buttonNamed = (el: HTMLElement, name: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name);

it("shares an approval already being saved by the Mac card or the phone", async () => {
  const { approveTaskDetail } = await import("./inboxCard");
  const { approveTask } = await import("./taskApproval");
  const current = { ...detail, bead: { ...detail.bead, id: "shared-approval" } };
  let release!: (actor: string) => void;
  let writes = 0;
  app.call.mockImplementation(async () => ++writes === 1 ? new Promise<string>((resolve) => { release = resolve; }) : "Sam");
  chat.tellConcierge.mockResolvedValue(true);
  const project = app.state.projects[0] as unknown as import("../logic").Project;
  const mac = approveTask(project, current.bead, current.comments);
  const phone = approveTaskDetail(project, current);
  release("Sam");
  expect(await Promise.all([mac, phone])).toEqual([{ ok: true, reached: true, note: "", actor: "Sam" }, { reached: true, note: "", actor: "Sam" }]);
  expect(writes).toBe(1);
  expect(chat.tellConcierge).toHaveBeenCalledTimes(1);
});

it("Approve on a blocked task posts the approval on the task and tells the Concierge", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? detail : cmd === "bead_write" ? "DROdio" : null));
  const { openInboxCard, closeInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const discuss = vi.fn();
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss });
  expect(inboxCardOverlay()!.textContent).toContain("Reading the task");
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  const el = await shown();
  expect(el.textContent).toContain("approve merging the release PR.");
  buttonNamed(el, "Approve")!.click();
  await vi.waitFor(() => expect(chat.tellConcierge).toHaveBeenCalled());
  expect(app.call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "yoke-9", write: { kind: "comment", text: "Approved. Go ahead." } });
  expect(chat.tellConcierge.mock.calls[0][1]).toContain("Approved. Go ahead.");
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("Approved. Posted on the task."));
  expect(buttonNamed(await shown(), "Approve")).toBeUndefined();
  closeInboxCard();
});

it("Approve on a question sends the approval to the agent that asked; Show in the chat opens it there", async () => {
  const { openInboxCard, closeInboxCard } = await import("./inboxCard");
  const discuss = vi.fn();
  openInboxCard({ kind: "ask", item: { project: "p", projectName: "Yoke", key: "q1", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?\nRecommendation: merge it." }, discuss });
  let el = await shown();
  document.body.append(el);
  // The card's own focus on opening comes first, as it does before anyone can press Approve.
  await new Promise((r) => requestAnimationFrame(r));
  expect(el.textContent).toContain("Shall I merge now?");
  expect(el.textContent).toContain("merge it.");
  buttonNamed(el, "Approve")!.focus();
  buttonNamed(el, "Approve")!.click();
  await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalled());
  expect(chat.sendMessage.mock.calls[0][1]).toBe('@vale Approved your recommendation: "merge it". Go ahead.');
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("Approved. Sent to vale."));
  el = await shown();
  // The redraw replaced the focused button; focus stays in the card, so Escape still reaches it.
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Show in the chat"));
  // Escape closes the card and is marked handled, so the window's Escape doesn't also leave the Inbox.
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.activeElement!.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  expect((await import("./inboxCard")).inboxCardOverlay()).toBeNull();
  el.remove();
  openInboxCard({ kind: "ask", item: { project: "p", projectName: "Yoke", key: "q1", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?\nRecommendation: merge it." }, discuss });
  el = await shown();
  buttonNamed(el, "Discuss")!.click();
  expect(discuss).not.toHaveBeenCalled();
  buttonNamed(await shown(), "Show in the chat")!.click();
  expect(discuss).toHaveBeenCalled();
  const { inboxCardOverlay } = await import("./inboxCard");
  expect(inboxCardOverlay()).toBeNull();
  closeInboxCard();
});

it("an approval that finishes after its card was closed doesn't mark the card open now", async () => {
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  let finish!: (ok: boolean) => void;
  chat.sendMessage.mockImplementationOnce(() => new Promise<boolean>((r) => (finish = r)));
  const approved = vi.fn();
  const a = { kind: "ask" as const, item: { project: "p", projectName: "Yoke", key: "a", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?" }, discuss: vi.fn(), approved };
  openInboxCard(a);
  const sent = approve(a);
  closeInboxCard();
  openInboxCard({ ...a, item: { ...a.item, key: "b", text: "Shall I deploy now?" }, approved: undefined });
  // One approval at a time: the new card's Approve waits until the first is done.
  expect(buttonNamed(await shown(), "Approve")!.disabled).toBe(true);
  finish(true);
  expect(await sent).toBe(true);
  expect(approved).toHaveBeenCalled();
  const el = await shown();
  expect(el.textContent).not.toContain("Approved.");
  expect(buttonNamed(el, "Approve")!.disabled).toBe(false);
  closeInboxCard();
});

it("a card is forgotten once the Inbox is left, and a task that can't be read says so", async () => {
  const { openInboxCard, inboxCardOverlay } = await import("./inboxCard");
  app.call.mockRejectedValueOnce(new Error("bd timed out"));
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() });
  await vi.waitFor(() => expect(inboxCardOverlay()!.textContent).toContain("This task couldn't be read."));
  expect(buttonNamed(inboxCardOverlay()!, "Approve")).toBeUndefined();
  app.state.mode = { kind: "view" };
  expect(inboxCardOverlay()).toBeNull();
  app.state.mode = { kind: "inbox" };
  expect(inboxCardOverlay()).toBeNull();
});

it("a card stays open while the Inbox shows under People", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? detail : null));
  const { openInboxCard, inboxCardOverlay, closeInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() });
  app.state.mode = { kind: "people" };
  app.inboxShown.mockReturnValue(true);
  try {
    expect(inboxCardOverlay()).not.toBeNull();
  } finally {
    app.inboxShown.mockImplementation(() => app.state.mode.kind === "inbox");
    app.state.mode = { kind: "inbox" };
    closeInboxCard();
  }
});

it.each([
  ["may have been saved", { kind: "unconfirmed", message: "not confirmed: unread" }, "Yoke can't tell whether the approval was saved. Look at the task's comments before approving again."],
  ["was refused", { kind: "refused", message: "Viewers can't change this project's tasks." }, "The approval wasn't saved. Try again."],
])("an approval that %s says so", async (_, error, words) => {
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "bead_show") return detail;
    if (cmd === "bead_write") throw error;
    return null;
  });
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const source = { kind: "task" as const, news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  expect(await approve(source)).toBe(false);
  expect((await shown()).textContent).toContain(words);
  closeInboxCard();
});

it("a task approved in a project without agents is done with: nobody else is told", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? detail : cmd === "bead_write" ? "DROdio" : null));
  app.state.status.set("p", { kitchen_id: "", agents: [], without_agents: true });
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const approved = vi.fn();
  const source = { kind: "task" as const, news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn(), approved };
  try {
    openInboxCard(source);
    await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
    expect((await shown()).querySelector<HTMLElement>("button.approve")!.title).toBe('Posts "Approved. Go ahead." on the task');
    expect(await approve(source)).toBe(true);
    expect(approved).toHaveBeenCalledTimes(1);
    expect(chat.tellConcierge).not.toHaveBeenCalled();
    expect((await shown()).textContent).not.toContain("Concierge wasn't told");
  } finally {
    closeInboxCard();
    app.state.status.delete("p");
  }
});

it.each<[string, boolean | Error]>([["says no", false], ["throws", new Error("outbox full")]])("a task approved but not passed on to the Concierge stays listed: telling it %s", async (_, told) => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? detail : cmd === "bead_write" ? "DROdio" : null));
  if (told instanceof Error) chat.tellConcierge.mockRejectedValueOnce(told);
  else chat.tellConcierge.mockResolvedValueOnce(told);
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const approved = vi.fn();
  const source = { kind: "task" as const, news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn(), approved };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  expect(await approve(source)).toBe(true);
  expect(approved).not.toHaveBeenCalled();
  expect((await shown()).textContent).toContain("the Concierge wasn't told");
  // Approving again only tells the Concierge: the task already has its approval.
  closeInboxCard();
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  expect(await approve(source)).toBe(true);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "bead_write")).toHaveLength(1);
  expect(chat.tellConcierge.mock.calls.at(-1)![1]).toContain("Approved. Go ahead.");
  expect(approved).toHaveBeenCalledOnce();
  closeInboxCard();
});

it("a task blocked anew with the same ask, after an approval the Concierge missed, gets its approval posted again", async () => {
  let current = detail;
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? current : cmd === "bead_write" ? "DROdio" : null));
  chat.tellConcierge.mockResolvedValueOnce(false);
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const source = { kind: "task" as const, news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("approve merging the release PR."));
  expect(await approve(source)).toBe(true);
  closeInboxCard();
  current = { ...detail, comments: [...detail.comments, { author: "vale", text: "Unblock: approve merging the release PR.\n", created_at: "2026-12-17T11:00:00Z" }] as BeadDetail["comments"] };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  expect(await approve(source)).toBe(true);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "bead_write")).toHaveLength(2);
  closeInboxCard();
});

it("a bare Unblock line the card doesn't read leaves a missed notice's approval as it was", async () => {
  let current = { ...detail, comments: [{ ...detail.comments[0], created_at: "2026-12-17T09:00:00Z" }] as BeadDetail["comments"] };
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? current : cmd === "bead_write" ? "DROdio" : null));
  chat.tellConcierge.mockResolvedValueOnce(false);
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const source = { kind: "task" as const, news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("approve merging the release PR."));
  expect(await approve(source)).toBe(true);
  closeInboxCard();
  current = { ...current, comments: [...current.comments, { author: "vale", text: "Unblock:\r\n", created_at: "2026-12-17T09:30:00Z" }] as BeadDetail["comments"] };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("approve merging the release PR."));
  expect(await approve(source)).toBe(true);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "bead_write")).toHaveLength(1);
  closeInboxCard();
});

it("Discuss talks with the project lead inside the card, out of the main chat, until taken there", async () => {
  const { decodeCardChat } = await import("../cardChatLogic");
  const { openInboxCard, closeInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const discuss = vi.fn();
  const item = { project: "p", projectName: "Yoke", key: "q7", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?\nRecommendation: merge it." };
  openInboxCard({ kind: "ask", item, discuss });
  let el = await shown();
  document.body.append(el);
  buttonNamed(el, "Discuss")!.click();
  el = await shown();
  expect(el.querySelector(".card-chat")?.textContent).toContain("not the main chat");
  // Nothing was said yet, so there is nothing to take to the main chat.
  expect(buttonNamed(el, "Take it to the main chat")!.disabled).toBe(true);

  const box = el.querySelector<HTMLTextAreaElement>(".card-chat textarea")!;
  box.value = "Why now and not after the release?";
  const counted: string[] = [];
  onUsed((f) => counted.push(f));
  el.querySelector<HTMLFormElement>(".card-chat-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(counted).toEqual(["message_sent"]));
  const [p, text, context] = chat.sendToLead.mock.calls[0] as [{ id: string }, string, string];
  // To the lead, never through the main chat's routing, and marked as this card's.
  expect([p.id, text]).toEqual(["p", "Why now and not after the release?"]);
  expect(decodeCardChat(context)).toEqual({ card: "ask:p:q7", about: "vale asks: Shall I merge now?" });
  await vi.waitFor(() => expect(box.value).toBe(""));

  // The lead's answer shows in the card.
  chat.threadTurns.mockReturnValue([
    { id: "c1", at: 2, text: "Why now and not after the release?", to: "p", label: "AD", answered: true, author: { role: "host", name: "Dana" }, context,
      replies: [{ at: 3, text: "## **The release** waits on this merge.", isFinal: true, key: "c1#0" }] },
  ]);
  el = inboxCardOverlay()!;
  expect([...el.querySelectorAll(".card-chat-line")].map((l) => l.textContent)).toEqual(["DanaWhy now and not after the release?", "ADThe release waits on this merge."]);
  // A redraw keeps the box the person is typing in.
  expect(el.querySelector(".card-chat textarea")).toBe(box);

  buttonNamed(el, "Take it to the main chat")!.click();
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalledTimes(2));
  const [, moved, movedContext] = chat.sendToLead.mock.calls[1] as [unknown, string, string];
  expect(moved).toContain("**Dana:** Why now and not after the release?");
  expect(moved).toContain("**AD:** **The release** waits on this merge.");
  expect(decodeCardChat(movedContext)).toEqual({ card: "ask:p:q7", about: "vale asks: Shall I merge now?", moved: ["c1", "c1#0"] });
  await vi.waitFor(() => expect(app.setView).toHaveBeenCalledWith("chat"));
  expect(app.select).toHaveBeenCalledWith("p");
  expect(inboxCardOverlay()).toBeNull();
  // The chat it opens names its project, noted while the Inbox was still the page.
  expect(arrival.leaveInboxFor).toHaveBeenCalledWith("p");
  expect(arrival.leaveInboxFor.mock.invocationCallOrder[0]).toBeLessThan(app.setMode.mock.invocationCallOrder[0]);
  expect(discuss).not.toHaveBeenCalled();
  el.remove();

  // Opened again with everything moved: nothing is left to take there, so nothing is posted twice.
  chat.threadTurns.mockReturnValue([
    ...chat.threadTurns(""),
    { id: "mv", at: 4, text: moved, to: "p", label: "AD", answered: false, author: { role: "host", name: "Dana" }, context: movedContext, replies: [] },
  ]);
  openInboxCard({ kind: "ask", item, discuss });
  buttonNamed(await shown(), "Discuss")!.click();
  el = inboxCardOverlay()!;
  expect(el.textContent).toContain("Taken to the main chat.");
  expect(buttonNamed(el, "Take it to the main chat")!.disabled).toBe(true);
  closeInboxCard();
});

it("Discuss on a question goes in the channel for chosen people it was asked in, a task's in General, and nothing goes when the channel can't be read", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const { openInboxCard, closeInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const item = { project: "p", projectName: "Yoke", key: "q5#1", at: 1, who: "vale", asker: "vale", text: "Offer Acme the secret price?" };
  const say = async (words: string) => {
    const el = inboxCardOverlay()!;
    el.querySelector<HTMLTextAreaElement>(".card-chat textarea")!.value = words;
    el.querySelector<HTMLFormElement>(".card-chat-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  };
  channels.channelOfMessage.mockResolvedValue("c1");
  channels.forChosenPeople.mockImplementation((_p, id) => id === "c1");
  chat.threadTurns.mockReturnValue([
    { id: "d1", at: 2, text: "Why?", to: "p", label: "AD", answered: true, author: { role: "host", name: "Dana" }, context: encodeCardChat({ card: "ask:p:q5#1", about: "vale asks: Offer Acme the secret price?" }), replies: [] },
  ]);
  openInboxCard({ kind: "ask", item, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  await say("Why that price?");
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalledTimes(1));
  expect(channels.channelOfMessage).toHaveBeenCalledWith("p", "q5#1");
  expect(chat.sendToLead.mock.calls[0][3]).toBe("c1");
  buttonNamed(inboxCardOverlay()!, "Take it to the main chat")!.click();
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalledTimes(2));
  expect(chat.sendToLead.mock.calls[1][3]).toBe("c1");
  // The chat opens on the channel it was posted in.
  await vi.waitFor(() => expect(app.setView).toHaveBeenCalledWith("chat"));
  expect(channels.showChannel).toHaveBeenCalledWith("p", "c1");

  // A channel of chosen agents doesn't hold the lead, and is open to everyone: General.
  chat.sendToLead.mockClear();
  channels.channelOfMessage.mockResolvedValue("c2");
  openInboxCard({ kind: "ask", item, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  await say("Why that price?");
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalledTimes(1));
  expect(chat.sendToLead.mock.calls[0][3]).toBe(false);
  buttonNamed(inboxCardOverlay()!, "Take it to the main chat")!.click();
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalledTimes(2));
  expect(chat.sendToLead.mock.calls[1][3]).toBe(false);
  await vi.waitFor(() => expect(channels.showChannel).toHaveBeenLastCalledWith("p", "general"));

  chat.sendToLead.mockClear();
  channels.channelOfMessage.mockResolvedValue(null);
  openInboxCard({ kind: "ask", item, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  await say("Why that price?");
  await vi.waitFor(() => expect(inboxCardOverlay()!.querySelector(".card-chat .notice")?.textContent).toBe("Couldn't tell which channel this question is in, so nothing was sent. Try again."));
  expect(inboxCardOverlay()!.querySelector<HTMLTextAreaElement>(".card-chat textarea")!.value).toBe("Why that price?");
  buttonNamed(inboxCardOverlay()!, "Take it to the main chat")!.click();
  await vi.waitFor(() => expect(inboxCardOverlay()!.querySelector(".card-chat .notice")?.textContent).toBe("Couldn't tell which channel this question is in, so nothing was posted. Try again."));
  expect(chat.sendToLead).not.toHaveBeenCalled();
  closeInboxCard();

  // A task isn't said in any channel: General, without reading the channels.
  channels.channelOfMessage.mockClear();
  app.call.mockImplementation(async () => detail);
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  await say("What's left?");
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalledTimes(1));
  expect(chat.sendToLead.mock.calls[0][3]).toBe(false);
  expect(channels.channelOfMessage).not.toHaveBeenCalled();
  closeInboxCard();
});

it("a question asked inside a card's conversation opens that conversation, answered there rather than with Approve", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const { openInboxCard, closeInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const about = { card: "ask:p:q7", about: "vale asks: Shall I merge now?" };
  const context = encodeCardChat(about);
  chat.threadTurns.mockReturnValue([
    { id: "c1", at: 2, text: "What breaks?", to: "p", label: "AD", answered: true, author: { role: "host", name: "Dana" }, context,
      replies: [{ at: 3, text: "Nothing. Shall I go ahead?\nRecommendation: go ahead.", isFinal: true, key: "c1#0" }] },
  ]);
  const item = { project: "p", projectName: "Yoke", key: "c1", at: 3, who: "AD", text: "Nothing. Shall I go ahead?\nRecommendation: go ahead." };
  openInboxCard({ kind: "ask", item, card: about, discuss: vi.fn() });
  const el = inboxCardOverlay()!;
  expect(el.querySelector(".card-chat textarea")).not.toBeNull();
  expect([...el.querySelectorAll(".card-chat-line")].map((l) => l.textContent)).toEqual(["DanaWhat breaks?", "ADNothing. Shall I go ahead?\nRecommendation: go ahead."]);
  expect([...el.querySelectorAll(".inbox-card-actions button")]).toEqual([]);
  const box = el.querySelector<HTMLTextAreaElement>(".card-chat textarea")!;
  box.value = "Yes, go ahead.";
  el.querySelector<HTMLFormElement>(".card-chat-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalledTimes(1));
  expect(chat.sendToLead.mock.calls[0][2]).toBe(context);
  closeInboxCard();
});

it("a message still unanswered can be moved, and a move on its way can't be posted twice by reopening the card", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const { openInboxCard, closeInboxCard, inboxCardOverlay } = await import("./inboxCard");
  chat.threadTurns.mockReturnValue([
    { id: "c1", at: 2, text: "Why?", to: "p", label: "AD", answered: false, author: { role: "host", name: "Dana" }, context: encodeCardChat({ card: "ask:p:q9", about: "x" }), replies: [] },
  ]);
  openInboxCard({ kind: "ask", item: { project: "p", projectName: "Yoke", key: "q9", at: 1, who: "vale", text: "Merge?" }, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  // A lead that never answers doesn't keep the conversation from the main chat.
  const move = buttonNamed(inboxCardOverlay()!, "Take it to the main chat")!;
  expect(move.disabled).toBe(false);
  let finish = (_: boolean) => {};
  chat.sendToLead.mockImplementationOnce(() => new Promise<boolean>((r) => (finish = r)));
  move.click();
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalledTimes(1));
  closeInboxCard();
  openInboxCard({ kind: "ask", item: { project: "p", projectName: "Yoke", key: "q9", at: 1, who: "vale", text: "Merge?" }, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  const again = buttonNamed(inboxCardOverlay()!, "Take it to the main chat")!;
  expect(again.disabled).toBe(true);
  again.click();
  expect(chat.sendToLead).toHaveBeenCalledTimes(1);
  finish(true);
  await new Promise((r) => setTimeout(r, 0));
  closeInboxCard();
});

it("a move that finishes after its card was closed doesn't pull the person into the chat; one that fails says so", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const { openInboxCard, closeInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const item = { project: "p", projectName: "Yoke", key: "q8", at: 1, who: "vale", asker: "vale", text: "Merge?" };
  chat.threadTurns.mockReturnValue([
    { id: "c1", at: 2, text: "Why?", to: "p", label: "AD", answered: true, author: { role: "host", name: "Dana" }, context: encodeCardChat({ card: "ask:p:q8", about: "vale asks: Merge?" }), replies: [] },
  ]);
  let finish = (_: boolean) => {};
  chat.sendToLead.mockImplementationOnce(() => new Promise<boolean>((r) => (finish = r)));
  openInboxCard({ kind: "ask", item, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  buttonNamed(inboxCardOverlay()!, "Take it to the main chat")!.click();
  await vi.waitFor(() => expect(chat.sendToLead).toHaveBeenCalled());
  closeInboxCard();
  finish(true);
  await new Promise((r) => setTimeout(r, 0));
  expect(app.setView).not.toHaveBeenCalled();
  expect(app.select).not.toHaveBeenCalled();

  chat.sendToLead.mockImplementationOnce(async () => false);
  openInboxCard({ kind: "ask", item, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  buttonNamed(inboxCardOverlay()!, "Take it to the main chat")!.click();
  await vi.waitFor(() => expect(inboxCardOverlay()!.querySelector(".card-chat .notice")?.textContent).toBe("It wasn't posted to the main chat. Try again."));
  expect(app.setView).not.toHaveBeenCalled();
  closeInboxCard();
});

it("a message the card couldn't send keeps its words and says why", async () => {
  chat.sendToLead.mockImplementation(async () => {
    chat.chat.sendError.set("p", "The lead isn't reachable.");
    return false;
  });
  const { openInboxCard, closeInboxCard } = await import("./inboxCard");
  app.call.mockImplementation(async () => detail);
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  const el = await shown();
  const box = el.querySelector<HTMLTextAreaElement>(".card-chat textarea")!;
  box.value = "What's left?";
  el.querySelector<HTMLFormElement>(".card-chat-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(async () => expect((await shown()).querySelector(".card-chat .notice")?.textContent).toBe("The lead isn't reachable."));
  expect(box.value).toBe("What's left?");
  expect(chat.chat.sendError.has("p")).toBe(false);
  closeInboxCard();
});

it("tells two same-named projects' approvals of the same PR number apart, each by its own repository", async () => {
  const projects = app.state.projects;
  const { openInboxCard, closeInboxCard } = await import("./inboxCard");
  app.state.projects = [
    { id: "desk", name: "Yoke", chief: "AD", kitchen: { host: "local", name: "yoke" } },
    { id: "site", name: "Yoke", chief: "AD", kitchen: { host: "imac", name: "yoke-site" } },
  ] as never;
  const asking = (id: string): BeadDetail => ({
    bead: { ...detail.bead, id },
    comments: [{ author: "app", text: "Unblock: approve merging PR #1072. It keeps unsent drafts.\n", created_at: "2026-12-17T10:00:00Z" }] as BeadDetail["comments"],
  });
  app.call.mockImplementation(async (cmd: string, a: { id: string; bead?: string; repo?: string | null; number?: number }) => {
    if (cmd === "bead_show") return asking(a.bead!);
    // Each project's bare number is its own repository's.
    if (cmd === "pull_request") return { repo: a.id === "desk" ? "yoke-is/yoke" : "yoke-is/yoke-site", state: "open", url: "" };
    return null;
  });
  const card = async (project: string) => {
    openInboxCard({ kind: "task", news: { project, id: `t-${project}`, title: "Keep unsent drafts" }, discuss: vi.fn() });
    await vi.waitFor(async () => expect((await shown()).textContent).toContain("· open"));
    const el = await shown();
    const read = { where: el.querySelector(".inbox-card-body > p.muted")!.textContent, pr: [...el.querySelectorAll(".inbox-card-part")].find((x) => x.querySelector("strong")!.textContent === "Pull request")!.querySelector("p")!.textContent, approve: !!buttonNamed(el, "Approve merge #1072") };
    closeInboxCard();
    return read;
  };
  try {
    const desk = await card("desk");
    const site = await card("site");
    expect(desk).toEqual({ where: "Yoke · yoke on this Mac", pr: "yoke-is/yoke #1072 · open", approve: true });
    expect(site).toEqual({ where: "Yoke · yoke-site on imac", pr: "yoke-is/yoke-site #1072 · open", approve: true });
    expect(app.call).toHaveBeenCalledWith("pull_request", { id: "desk", repo: null, number: 1072 });
    expect(app.call).toHaveBeenCalledWith("pull_request", { id: "site", repo: null, number: 1072 });
  } finally {
    app.state.projects = projects;
  }
});

it("offers no Approve for a merge GitHub didn't confirm, and says what's missing", async () => {
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "bead_show") return { ...detail, comments: [{ author: "app", text: "Unblock: approve merging PR #77.\n", created_at: "2026-12-17T10:00:00Z" }] };
    if (cmd === "pull_request") return { repo: "yoke-is/yoke", state: null, url: "" };
    return null;
  });
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge it" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("yoke-is/yoke #77 · GitHub didn't confirm it"));
  const el = await shown();
  expect(buttonNamed(el, "Approve")).toBeUndefined();
  expect(buttonNamed(el, "Discuss")).toBeDefined();
});

it("offers no Approve on a task whose project is gone", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? detail : null));
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "gone", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  const el = await shown();
  expect(el.textContent).toContain("This project isn't in Yoke any more.");
  expect(buttonNamed(el, "Approve")).toBeUndefined();
});

it("says a merge isn't checked while everything is stopped, and offers no Approve", async () => {
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "bead_show") return { ...detail, comments: [{ author: "app", text: "Unblock: approve merging PR #77.\n", created_at: "2026-12-17T10:00:00Z" }] };
    if (cmd === "pull_request") throw { kind: "stopped", message: "Everything is stopped." };
    return null;
  });
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge it" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("#77 · not checked on GitHub while everything is stopped"));
  expect(buttonNamed(await shown(), "Approve")).toBeUndefined();
});

it("offers no Approve for a pull request that is already merged", async () => {
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "bead_show") return { ...detail, comments: [{ author: "app", text: "Unblock: approve merging PR #78.\n", created_at: "2026-12-17T10:00:00Z" }] };
    if (cmd === "pull_request") return { repo: "yoke-is/yoke", state: "merged", url: "" };
    return null;
  });
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge it" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("yoke-is/yoke #78 · merged, so there's nothing to merge"));
  expect([...(await shown()).querySelectorAll("button")].some((b) => b.textContent?.startsWith("Approve"))).toBe(false);
});

it("shows every pull request a merge approval names, and offers Approve only once each is confirmed", async () => {
  const states: Record<number, string | null> = { 30: "open", 12: null };
  app.call.mockImplementation(async (cmd: string, a: { number?: number }) => {
    if (cmd === "bead_show") return { ...detail, comments: [{ author: "app", text: "Unblock: approve merging PR #30 once #12 lands.\n", created_at: "2026-12-17T10:00:00Z" }] };
    if (cmd === "pull_request") return { repo: "yoke-is/yoke", state: states[a.number!], url: "" };
    return null;
  });
  const { openInboxCard, closeInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge it" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("yoke-is/yoke #12 · GitHub didn't confirm it"));
  const el = await shown();
  expect(el.textContent).toContain("Pull requests it names");
  expect(el.textContent).toContain("yoke-is/yoke #30 · open");
  expect(buttonNamed(el, "Approve")).toBeUndefined();
  closeInboxCard();
  states[12] = "open";
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge it" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("yoke-is/yoke #12 · open"));
  // Two named: Approve doesn't claim to merge one of them.
  expect(buttonNamed(await shown(), "Approve")).toBeDefined();
  expect([...(await shown()).querySelectorAll("button")].some((b) => b.textContent?.startsWith("Approve merge"))).toBe(false);
  // The next card opened starts without it.
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? detail : null));
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("approve merging the release PR."));
  expect((await shown()).textContent).not.toContain("Pull request");
  expect(buttonNamed(await shown(), "Approve")).toBeDefined();
});

/** The card's buttons as drawn, its lead first, then whether each looks like the lead. */
const actions = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>(".inbox-card-actions button")].map((b) => [b.textContent, b.className]);
const MSG = "01MAMSQCNJYYXRXE45Z0TJJ6WP";
const openTaskAsking = async (note: string, title = "A task", labels = ["needs-you"]) => {
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "bead_show") return { bead: { ...detail.bead, labels }, comments: note ? [{ author: "vale", text: `Unblock: ${note}\n`, created_at: "2026-12-17T10:00:00Z" }] : [] };
    if (cmd === "pull_request") return { repo: "yoke-is/yoke", state: "open", url: "" };
    return null;
  });
  const discuss = vi.fn();
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title }, discuss });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  return discuss;
};

it("a question leads with Approve when that is all it needs, else with Show in the chat; Discuss is a link after them", async () => {
  const { openInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const discuss = vi.fn();
  const item = { project: "p", projectName: "Yoke", key: "q1", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?\nRecommendation: merge it." };
  openInboxCard({ kind: "ask", item, discuss });
  expect(actions(await shown())).toEqual([["Approve", "approve"], ["Show in the chat", "second"], ["Discuss", "link"]]);
  openInboxCard({ kind: "ask", item: { ...item, text: "Which name do you want?" }, discuss });
  const el = await shown();
  expect(actions(el)).toEqual([["Show in the chat", ""], ["Discuss", "link"]]);
  buttonNamed(el, "Show in the chat")!.click();
  expect(discuss).toHaveBeenCalledTimes(1);
  expect(inboxCardOverlay()).toBeNull();
});

it("a blocked task whose step is on a pull request leads with opening it, and stays open for its context", async () => {
  await openTaskAsking("Review PR #12 and say which layout you want.");
  let el = await shown();
  expect(actions(el)).toEqual([["Open PR #12", ""], ["Open on the Board", "second"], ["Discuss", "link"]]);
  // The pull request it names is a link too, with its state.
  await vi.waitFor(() => expect(el.querySelector(".inbox-card-part .pr-pill")!.textContent).toBe("PR #12 · open"));
  buttonNamed(el, "Open PR #12")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/12" }));
  // A bare number's repository is the task's own project's.
  expect(app.call).toHaveBeenCalledWith("pull_request", { id: "p", repo: null, number: 12, destinationOnly: true });
  el = await shown();
  expect(el.textContent).toContain("which layout you want");
});

it("a pull request that can't be opened says so, and the Board is still a press away", async () => {
  const discuss = await openTaskAsking("Review PR #12.");
  app.call.mockImplementation(async () => { throw { kind: "stopped" }; });
  buttonNamed(await shown(), "Open PR #12")!.click();
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("PR #12 couldn't be opened. Open the task on the Board instead."));
  buttonNamed(await shown(), "Open on the Board")!.click();
  expect(discuss).toHaveBeenCalled();
});

it("a blocked task whose step is in a chat message leads there, only while this project's chat holds it", async () => {
  chat.threadTurns.mockReturnValue([{ id: MSG, replies: [] }]);
  await openTaskAsking(`Check the two shots in msg-${MSG}, then review PR #12.`);
  let el = await shown();
  expect(actions(el)[0]).toEqual(["Show in the chat", ""]);
  const pill = el.querySelector<HTMLElement>(".inbox-card-part .msg-pill")!;
  expect([pill.textContent, pill.dataset.cites]).toEqual(["msg-0TJJ6WP", MSG]);
  buttonNamed(el, "Show in the chat")!.click();
  expect(chatView.showInChat).toHaveBeenCalledWith("p", MSG);
  expect(app.select).toHaveBeenCalledWith("p");
  // The chat it opens names its project, noted while the Inbox was still the page.
  expect(arrival.leaveInboxFor.mock.invocationCallOrder[0]).toBeLessThan(app.setMode.mock.invocationCallOrder[0]);
  expect((await import("./inboxCard")).inboxCardOverlay()).toBeNull();

  chat.threadTurns.mockReturnValue([]);
  await openTaskAsking(`Check the two shots in msg-${MSG}, then review PR #12.`);
  el = await shown();
  expect(actions(el)[0]).toEqual(["Open PR #12", ""]);
  expect(el.querySelector(".msg-pill")).toBeNull();
});

it("says who will see a task's conversation in the main chat: only the host, when a line to be moved is theirs alone", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const said = (id: string, moved?: string[]) => ({ id, at: 2, text: "Why?", to: "p", label: "AD", answered: true, author: { role: "host", name: "Dana" }, context: encodeCardChat({ card: "task:p:yoke-9", about: "x", ...(moved && { moved }) }), replies: [] });
  chat.chat.threads.set("p", [
    { type: "sent", id: "c1", at: 1, to: "p", label: "AD", text: "<!-- yoke:imessage quoted Private. -->\nWhy?" },
    { type: "sent", id: "c2", at: 2, to: "p", label: "AD", text: "Why?" },
  ]);
  const seen = async (turns: unknown[]) => {
    chat.threadTurns.mockReturnValue(turns);
    await openTaskAsking("Review PR #12.");
    buttonNamed(await shown(), "Discuss")!.click();
    return buttonNamed(await shown(), "Take it to the main chat")!.title;
  };
  const mine = "Posts what was said here to the project's chat, where only you see it";
  const all = "Posts what was said here to the project's chat, where everyone in it can read it";
  expect(await seen([said("c2")])).toBe(all);
  expect(await seen([said("c1"), said("c2")])).toBe(mine);
  // An answer to an open message that names the private one keeps the whole post with the host.
  const naming = { ...said("c2"), replies: [{ key: "c2#0", at: 3, isFinal: true, text: "As msg-c1 asks." }] };
  expect(await seen([naming])).toBe(mine);
  // The private line went earlier, so this move leaves it out.
  expect(await seen([said("c1"), said("m1", ["c1"]), said("c2")])).toBe(all);
  // Known only once the thread is read, with the card already open.
  const events = chat.chat.threads.get("p")!;
  chat.chat.threads.delete("p");
  expect(await seen([said("c1")])).toBe(all);
  chat.chat.threads.set("p", events);
  expect(buttonNamed(await shown(), "Take it to the main chat")!.title).toBe(mine);
  chat.chat.threads.clear();
});

it("of two messages a step cites, links the one the chat shows and leaves the other as written", async () => {
  const other = "01MAMRY7QHME9Q8NTPMW1WD7Q8";
  chat.threadTurns.mockReturnValue([{ id: MSG, replies: [] }]);
  await openTaskAsking(`Compare msg-${other} with msg-${MSG}.`);
  const el = await shown();
  expect([...el.querySelectorAll(".inbox-card-part")][0].textContent).toContain(`Compare msg-${other} with msg-0TJJ6WP.`);
  expect(actions(el)[0]).toEqual(["Show in the chat", ""]);
});

it("doesn't lead to a message the chat doesn't show, as one said only in an Inbox card", async () => {
  chat.threadTurns.mockReturnValue([{ id: MSG, replies: [] }]);
  chatView.chatTurns.mockReturnValue([]);
  await openTaskAsking(`Decide what msg-${MSG} asks.`);
  const el = await shown();
  expect(actions(el)[0]).toEqual(["Open on the Board", ""]);
  expect(el.querySelector(".msg-pill")).toBeNull();
});

it("a step that mentions merging without asking to approve it still leads to where it is done", async () => {
  await openTaskAsking("Review PR #12 and say whether to merge it.");
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("yoke-is/yoke #12 · open"));
  expect(actions(await shown())[0]).toEqual(["Open PR #12", ""]);
  // One that only explains the wait isn't the step, though GitHub can't confirm it.
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "bead_show") return { ...detail, comments: [{ author: "vale", text: "Unblock: \nThe blocker: PR #12 can't merge until the key exists.\nProposed fix: Make one there.\nWhat you can do: Sign in to the portal.\n", created_at: "2026-12-17T10:00:00Z" }] };
    if (cmd === "pull_request") return { repo: "yoke-is/yoke", state: null, url: "" };
    return null;
  });
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "A key" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("GitHub didn't confirm it"));
  expect(actions(await shown())[0]).toEqual(["Open on the Board", ""]);
});

it("doesn't lead to a pull request GitHub says is merged, whether the merge was approved or only to be reviewed", async () => {
  const comment = (text: string) => ({ author: "vale", text, created_at: "2026-12-17T10:00:00Z" });
  for (const comments of [[comment("Unblock: approve merging PR #12.\n"), comment("Approved. Go ahead.")], [comment("Unblock: Review PR #12 and say whether to merge it.\n")]]) {
    app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? { ...detail, comments } : cmd === "pull_request" ? { repo: "yoke-is/yoke", state: "merged", url: "" } : null));
    const { openInboxCard, closeInboxCard } = await import("./inboxCard");
    openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "A merge" }, discuss: vi.fn() });
    await vi.waitFor(async () => expect((await shown()).textContent).toContain("so there's nothing to merge"));
    expect(actions(await shown())[0]).toEqual(["Open on the Board", ""]);
    closeInboxCard();
  }
});

it("holds the lead's place while the state of the pull request to review is read, and goes by that one's alone", async () => {
  let answer!: (x: unknown) => void;
  app.call.mockImplementation((cmd: string, a: { repo?: string | null }) => {
    if (cmd === "bead_show") return Promise.resolve({ ...detail, comments: [{ author: "vale", text: "Unblock: Review PR #12 and say whether to merge it after yoke-is/yoke-site#12.\n", created_at: "2026-12-17T10:00:00Z" }] });
    if (cmd === "pull_request") return a.repo ? Promise.resolve({ repo: "yoke-is/yoke-site", state: "merged", url: "" }) : new Promise((r) => (answer = r));
    return Promise.resolve(null);
  });
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "A review" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("yoke-is/yoke-site #12 · merged"));
  expect(actions(await shown())[0]).toEqual(["Checking…", ""]);
  answer({ repo: "yoke-is/yoke", state: "open", url: "" });
  await vi.waitFor(async () => expect(actions(await shown())[0]).toEqual(["Open PR #12", ""]));
});

it("tells two pull requests with one number apart by their repository", async () => {
  app.call.mockImplementation(async (cmd: string, a: { repo?: string | null }) => {
    if (cmd === "bead_show") return { ...detail, comments: [{ author: "vale", text: "Unblock: Say whether to merge #12 or yoke-is/yoke-site#12.\n", created_at: "2026-12-17T10:00:00Z" }] };
    if (cmd === "pull_request") return a.repo ? { repo: "yoke-is/yoke-site", state: "open", url: "" } : { repo: "yoke-is/yoke", state: "merged", url: "" };
    return null;
  });
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Which one" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toMatch(/yoke-is\/yoke #12 · merged.*yoke-is\/yoke-site #12 · open/s));
  expect(actions(await shown())[0]).toEqual(["Open PR #12", ""]);
});

it("a blocked task that names no place leads with the Board", async () => {
  // The pull request only explains the wait; it isn't where the step is done.
  await openTaskAsking("\nThe blocker: PR #12 needs a key from the portal.\nProposed fix: Make one there.\nWhat you can do: Sign in to the portal.");
  await vi.waitFor(async () => expect((await shown()).querySelector(".pr-pill")!.textContent).toBe("PR #12 · open"));
  expect(actions(await shown())).toEqual([["Open on the Board", ""], ["Discuss", "link"]]);
});

it("a task held for one reading leads to the Concierge's card in the chat", async () => {
  const b = "01MAMRY7QHME9Q8NTPMW1WD7Q8";
  chat.threadTurns.mockReturnValue([{ id: "t1", replies: [{ key: "t1#0", text: `Two asks.\n<!-- yoke:one-reading bead=yoke-9 a=msg-${MSG} b=msg-${b} -->` }] }]);
  await openTaskAsking("", "A task", ["one-reading"]);
  buttonNamed(await shown(), "Show in the chat")!.click();
  expect(chatView.showInChat).toHaveBeenCalledWith("p", "t1#0");
  // Without that card, the chat itself.
  chatView.showInChat.mockReset();
  chat.threadTurns.mockReturnValue([]);
  await openTaskAsking("", "A task", ["one-reading"]);
  buttonNamed(await shown(), "Show in the chat")!.click();
  expect(chatView.showInChat).not.toHaveBeenCalled();
  expect(app.setView).toHaveBeenCalledWith("chat");
});

it("holds the lead's place until a merge is checked, so no button becomes Approve under a press", async () => {
  let answer!: (x: unknown) => void;
  app.call.mockImplementation((cmd: string) => {
    if (cmd === "bead_show") return Promise.resolve({ ...detail, comments: [{ author: "app", text: "Unblock: approve merging PR #77.\n", created_at: "2026-12-17T10:00:00Z" }] });
    if (cmd === "pull_request") return new Promise((r) => (answer = r));
    return Promise.resolve(null);
  });
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge it" }, discuss: vi.fn() });
  const held = [["Checking…", ""], ["Open on the Board", "second"], ["Discuss", "link"]];
  expect(actions(await shown())).toEqual(held);
  expect(buttonNamed(await shown(), "Checking…")!.disabled).toBe(true);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("checking on GitHub"));
  expect(actions(await shown())).toEqual(held);
  answer({ repo: "yoke-is/yoke", state: "open", url: "" });
  await vi.waitFor(async () => expect(actions(await shown())).toEqual([["Approve merge #77", "approve"], ["Open on the Board", "second"], ["Discuss", "link"]]));
  // The merge it approves is a link, in the state that check read.
  await vi.waitFor(async () => expect((await shown()).querySelector(".pr-pill")!.textContent).toBe("yoke-is/yoke #77 · open"));
});

it("holds the lead's place while the task itself is read", async () => {
  let read!: (x: unknown) => void;
  app.call.mockImplementation((cmd: string) => (cmd === "bead_show" ? new Promise((r) => (read = r)) : Promise.resolve(null)));
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() });
  expect(actions(await shown())).toEqual([["Checking…", ""], ["Open on the Board", "second"], ["Discuss", "link"]]);
  read(detail);
  await vi.waitFor(async () => expect(actions(await shown())).toEqual([["Approve", "approve"], ["Open on the Board", "second"], ["Discuss", "link"]]));
});

it("a merge GitHub didn't confirm leads with looking at it, and one already merged with the Board", async () => {
  for (const [state, lead] of [[null, "Open PR #77"], ["merged", "Open on the Board"]] as const) {
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "bead_show") return { ...detail, comments: [{ author: "app", text: "Unblock: approve merging PR #77.\n", created_at: "2026-12-17T10:00:00Z" }] };
      if (cmd === "pull_request") return { repo: "yoke-is/yoke", state, url: "" };
      return null;
    });
    const { openInboxCard } = await import("./inboxCard");
    openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge it" }, discuss: vi.fn() });
    await vi.waitFor(async () => expect(actions(await shown())[0]).toEqual([lead, ""]));
  }
});

/** Opens a blocked task whose Unblock note is `note`, with `pr` answering each pull request read. */
const openWithPrs = async (note: string, pr: (a: { repo: string | null; number: number }) => unknown, projectId = "p") => {
  app.call.mockImplementation(async (cmd: string, a: { repo: string | null; number: number }) => {
    if (cmd === "bead_show") return { ...detail, comments: [{ author: "vale", text: `Unblock: ${note}\n`, created_at: "2026-12-17T10:00:00Z" }] };
    return cmd === "pull_request" ? pr(a) : null;
  });
  const discuss = vi.fn();
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: projectId, id: "yoke-9", title: "A task" }, discuss });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  return discuss;
};
const linksIn = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>(".inbox-card-part button.link")].map((b) => b.textContent);

const inState = (state: string) => () => ({ repo: "yoke-is/yoke", state, url: "" });

it("a request for more than a merge is checked first, then can be approved, and the card says only what was checked", async () => {
  for (const note of [
    "\nThe blocker: PR #901 had to merge before the site could go live.\nProposed fix: Deploy the site from main.\nWhat you can do: Approve the deploy.",
    "\nThe blocker: The plan is full, so PR #901 can't merge.\nProposed fix: Buy 5 more seats for $40 a month.\nWhat you can do: Approve buying the seats.",
    "\nThe blocker: The site waits.\nProposed fix: Merge PR #901, then deploy.\nWhat you can do: Approve merging PR #901.",
    "Approve the post-merge deploy of PR #901.",
    "Approve merging PR #901. Then deploy it.",
    "Approve merging PR #901 and deploying it.",
    "Approve the deploy now that tests pass and merge PR #901.",
    "Approve the release without waiting and merge PR #901.",
    "Approve the deploy before Friday and merge PR #901.",
    "Approve reverting the menu by merging PR #901.",
    "Approve the release. The merge of PR #901 is included.",
    "Approve the release so PR #901 merges.",
    "Approve the deploy since CI is green merge PR #901.",
    "Approve desplegar la web sin hacer merge de PR #901.",
  ]) for (const [state, says] of [["merged", "yoke-is/yoke #901 is already merged"], ["closed", "yoke-is/yoke #901 is already closed"], ["open", "yoke-is/yoke #901 · open"]]) {
    let answer!: (x: unknown) => void;
    await openWithPrs(note, () => new Promise((r) => (answer = r)));
    await vi.waitFor(async () => expect((await shown()).textContent).toContain("checking on GitHub"));
    expect(actions(await shown()).filter(([label]) => label.startsWith("Approve")), note).toEqual([]);
    answer(inState(state)());
    await vi.waitFor(async () => expect((await shown()).textContent, note).toContain(`${says}. Yoke checked only that.`));
    expect(actions(await shown())[0], `${note} ${state}`).toEqual(["Approve", "approve"]);
    expect((await shown()).textContent).not.toMatch(/nothing to merge|Approve is/);
  }
  buttonNamed(await shown(), "Approve")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "yoke-9", write: { kind: "comment", text: "Approved. Go ahead." } }));
});

it("a request for nothing but a merge gets no Approve of any kind until GitHub has answered", async () => {
  for (const note of ["approve merging PR #901.", "Approve PR #901. It merges the new menu.", "Approve merging PR #901 once CI is green."]) {
    let answer!: (x: unknown) => void;
    await openWithPrs(note, () => new Promise((r) => (answer = r)));
    await vi.waitFor(async () => expect((await shown()).textContent).toContain("checking on GitHub"));
    expect(actions(await shown()).filter(([label]) => label.startsWith("Approve")), note).toEqual([]);
    answer(inState("open")());
    await vi.waitFor(async () => expect(actions(await shown())[0]).toEqual(["Approve merge #901", "approve"]));
  }
});

it("a request for nothing but a merge can't be approved once none is open", async () => {
  for (const note of [
    "approve merging PR #901.",
    "Approve PR #901. It merges the new menu.",
    "\nThe blocker: The release waits.\nProposed fix: Merge PR #901.\nWhat you can do: Approve.",
    "approve merging PR #901 and PR #902.",
  ]) for (const state of ["merged", "closed"]) {
    await openWithPrs(note, inState(state));
    await vi.waitFor(async () => expect((await shown()).textContent).toContain(`${state}, so there's nothing to merge`));
    expect(buttonNamed(await shown(), "Approve")).toBeUndefined();
  }
});

it("of two pull requests to merge, says which has nothing left to merge", async () => {
  await openWithPrs("approve merging PR #901 and PR #902.", (a) => inState(a.number === 901 ? "merged" : "open")());
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("yoke-is/yoke #901 · merged, so there's nothing to merge"));
  expect((await shown()).textContent).toContain("yoke-is/yoke #902 · open");
  expect(actions(await shown())[0]).toEqual(["Approve", "approve"]);
});

it("checks the pull request a step names, though nothing speaks of merging: a merged or closed one doesn't lead", async () => {
  for (const state of ["merged", "closed"]) {
    const answers: ((x: unknown) => void)[] = [];
    await openWithPrs("Review PR #901 and say which layout you want.", () => new Promise((r) => answers.push(r)));
    expect(actions(await shown())).toEqual([["Checking…", ""], ["Open on the Board", "second"], ["Discuss", "link"]]);
    answers.forEach((r) => r({ repo: "yoke-is/yoke", state, url: "" }));
    await vi.waitFor(async () => expect(actions(await shown())).toEqual([["Open on the Board", ""], ["Discuss", "link"]]));
  }
  // One that couldn't be read still leads: looking at it is the step.
  await openWithPrs("Review PR #901 and say which layout you want.", () => { throw { kind: "stopped" }; });
  await vi.waitFor(async () => expect(actions(await shown())[0]).toEqual(["Open PR #901", ""]));
});

it("holds the lead's place as wide as the button that may follow", async () => {
  const pending = () => new Promise(() => {});
  for (const [note, wide] of [
    ["Review PR #901 now.", "Open PR #901"],
    ["Review PR #901 and say whether to merge it.", "Open PR #901"],
    ["Approve merging PR #901.", "Approve merge #901"],
  ]) {
    await openWithPrs(note, pending);
    expect(buttonNamed(await shown(), "Checking…")!.dataset.holds).toBe(wide);
  }
});

it("an answer about a step's pull request that comes after another card opened doesn't touch that one", async () => {
  const answers: ((x: unknown) => void)[] = [];
  await openWithPrs("Review PR #901.", () => new Promise((r) => answers.push(r)));
  await openWithPrs("Review PR #902.", () => ({ repo: "yoke-is/yoke", state: "open", url: "" }));
  await vi.waitFor(async () => expect(actions(await shown())[0]).toEqual(["Open PR #902", ""]));
  answers.forEach((r) => r({ repo: "yoke-is/yoke", state: "merged", url: "" }));
  await new Promise((r) => setTimeout(r));
  expect(actions(await shown())[0]).toEqual(["Open PR #902", ""]);
});

it("an answer about a merge that comes after another card opened doesn't touch that one's merge", async () => {
  let answer!: (x: unknown) => void;
  await openWithPrs("Approve merging PR #901.", () => new Promise((r) => (answer = r)));
  await openWithPrs("Approve merging PR #902.", () => new Promise(() => {}));
  answer({ repo: "yoke-is/yoke", state: "open", url: "" });
  await new Promise((r) => setTimeout(r));
  expect(actions(await shown())[0]).toEqual(["Checking…", ""]);
  expect((await shown()).textContent).toContain("#902 · checking on GitHub");
});

it("links each pull request it lists while its state isn't known, or when there are too many to check", async () => {
  for (const [answer, said] of [
    [() => new Promise(() => {}), "checking on GitHub"],
    [() => { throw { kind: "stopped" }; }, "while everything is stopped"],
    [() => ({ repo: "yoke-is/yoke", state: null, url: "" }), "didn't confirm it"],
    [() => { throw { kind: "host_only" }; }, "only the owner's Mac reads GitHub"],
  ] as const) {
    await openWithPrs("Approve merging yoke-is/yoke#913.", answer);
    await vi.waitFor(async () => expect((await shown()).textContent).toContain(said));
    expect(linksIn(await shown())).toEqual(["yoke-is/yoke #913"]);
  }
  buttonNamed(await shown(), "yoke-is/yoke #913")!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/913" }));

  await openWithPrs("approve merging PR #1, #2, #3, #4, #5 and #6.", () => null);
  expect(linksIn(await shown())).toEqual(["#1", "#2", "#3", "#4", "#5", "#6"]);
  // None of them is known to be open, so none leads.
  expect(actions(await shown())[0]).toEqual(["Open on the Board", ""]);
});

it("an invited person gets a link only where the repository is named, and no lead to one it can't open", async () => {
  app.state.role = "guest";
  try {
    const hostOnly = () => { throw { kind: "host_only" }; };
    await openWithPrs("Approve merging PR #913 after yoke-is/yoke#914.", hostOnly);
    await vi.waitFor(async () => expect((await shown()).textContent).toContain("only the owner's Mac reads GitHub"));
    expect(linksIn(await shown())).toEqual(["yoke-is/yoke #914"]);
    await openWithPrs("Review PR #913.", hostOnly);
    await vi.waitFor(async () => expect(actions(await shown())[0]).toEqual(["Open on the Board", ""]));
    await openWithPrs("Review yoke-is/yoke#914.", hostOnly);
    await vi.waitFor(async () => expect(actions(await shown())[0]).toEqual(["Open PR #914", ""]));
  } finally {
    app.state.role = "host";
  }
});

it("names the owner of the card's own project, not the one on screen, as whose Mac reads GitHub", async () => {
  // Someone else's project, beside this Mac's own, which is the one selected.
  Object.assign(app.state, { selected: "own", joined: [{ room: "p", host: { name: "Lena Ortiz" } }] });
  try {
    await openWithPrs("Approve merging yoke-is/yoke#913.", () => { throw { kind: "host_only" }; });
    await vi.waitFor(async () => expect((await shown()).textContent).toContain("only Lena Ortiz's Mac reads GitHub, so it isn't checked here"));
  } finally {
    Object.assign(app.state, { selected: undefined, joined: undefined });
  }
});

it("links nothing on a task whose project is gone", async () => {
  await openWithPrs("Approve merging yoke-is/yoke#913.", () => ({ repo: "yoke-is/yoke", state: null, url: "" }), "gone");
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("didn't confirm it"));
  expect(linksIn(await shown())).toEqual([]);
  expect(actions(await shown())[0]).toEqual(["Open on the Board", ""]);
});

it("a redraw gives focus back to the button that had it, and never moves it to Approve", async () => {
  for (const [name, now] of [["Open on the Board", "Open on the Board"], ["Discuss", "Discuss"], ["yoke-is/yoke #902", "Open on the Board"]]) {
    let answer!: (x: unknown) => void;
    await openWithPrs("Approve merging yoke-is/yoke#902.", () => new Promise((r) => (answer = r)));
    await vi.waitFor(async () => expect((await shown()).textContent).toContain("checking on GitHub"));
    const el = await shown();
    document.body.append(el);
    // The card's own focus on opening comes first.
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    buttonNamed(el, name)!.focus();
    expect(document.activeElement!.textContent).toBe(name);
    answer({ repo: "yoke-is/yoke", state: "open", url: "" });
    await vi.waitFor(async () => expect(buttonNamed(await shown(), "Approve merge #902")).toBeDefined());
    await new Promise((r) => setTimeout(r));
    expect(document.activeElement!.textContent).toBe(now);
    el.remove();
  }
});

it("a question asked inside another card never says it is in the chat", async () => {
  const { openInboxCard, closeInboxCard } = await import("./inboxCard");
  const { encodeCardChat } = await import("../cardChatLogic");
  const about = { card: "ask:p:q7", about: "vale asks: Shall I merge now?" };
  for (const [text, said] of [
    ["1. Which colour?\n2. Which size?", ["The whole message is in the conversation below.", "Answer each one below."]],
    ["1. Which colour?\n2. Which size?\n![a](a.png)", ["in the conversation below, except its pictures, which this card can't show."]],
    ["Which of these?\n![a](a.png)", ["It has a picture, which this card can't show."]],
    ["Which one?\nI recommend A.\nI also recommend B.", ["Pick one below."]],
  ] as const) {
    chat.threadTurns.mockReturnValue([{ id: "c1", at: 2, text: "And?", to: "p", label: "AD", answered: true, author: { role: "host", name: "Dana" }, context: encodeCardChat(about), replies: [{ at: 3, text, isFinal: true, key: "c1#0" }] }]);
    openInboxCard({ kind: "ask", item: { project: "p", projectName: "Yoke", key: "c1", at: 3, who: "AD", text }, card: about, discuss: vi.fn() });
    const body = (await shown()).querySelector(".inbox-card-body")!.textContent!;
    for (const s of said) expect(body).toContain(s);
    expect(body).not.toContain("in the chat");
    expect(body).not.toContain("the chat shows");
    closeInboxCard();
  }
});

it("reads no more than five pull requests for one card, and then offers no Approve", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? { ...detail, comments: [{ author: "app", text: "Unblock: approve merging #1, #2, #3, #4, #5 and #6.\n", created_at: "2026-12-17T10:00:00Z" }] } : null));
  const { openInboxCard } = await import("./inboxCard");
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge them" }, discuss: vi.fn() });
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("More than 5, too many to check here"));
  expect(buttonNamed(await shown(), "Approve")).toBeUndefined();
  expect(app.call).not.toHaveBeenCalledWith("pull_request", expect.anything());
});

it("says when a card's message is still being sent, and when it couldn't be", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const { openInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const item = { project: "p", projectName: "Yoke", key: "q7", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?\nRecommendation: merge it." };
  const sent = { id: "c7", at: 2, text: "Why now?", to: "p", label: "AD", answered: false, author: { role: "host", name: "Dana" }, context: encodeCardChat({ card: "ask:p:q7", about: "x" }), replies: [] };
  const says = async (...turns: object[]) => {
    chat.threadTurns.mockReturnValue(turns);
    openInboxCard({ kind: "ask", item, discuss: vi.fn() });
    buttonNamed(await shown(), "Discuss")!.click();
    return [...inboxCardOverlay()!.querySelectorAll('.card-chat-lines [role="status"]')].map((l) => l.textContent);
  };
  expect(await says({ ...sent, sending: true })).toEqual(["Sending to AD…"]);
  expect(await says({ ...sent, notSent: true })).toEqual(["Not sent to AD. Ask again in the chat."]);
  expect(await says({ ...sent, notSent: true }, { ...sent, id: "c8", at: 3 })).toEqual(["Not sent to AD. Ask again in the chat.", "Waiting for AD…"]);
  expect(await says(sent)).toEqual(["Waiting for AD…"]);
});

it("says on the one message of a card that may not have reached the lead, as a detail", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const { openInboxCard, closeInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const item = { project: "p", projectName: "Yoke", key: "q8", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?\nRecommendation: merge it." };
  const sent = { id: "c8", at: 2, text: "Why now?", to: "p", label: "AD", answered: false, author: { role: "host", name: "Dana" }, context: encodeCardChat({ card: "ask:p:q8", about: "x" }), replies: [] };
  const later = { ...sent, id: "c9", at: 3, text: "And who asked?" };
  chat.threadTurns.mockReturnValue([sent, later]);
  openInboxCard({ kind: "ask", item, discuss: vi.fn() });
  buttonNamed(await shown(), "Discuss")!.click();
  const titles = () => [...inboxCardOverlay()!.querySelectorAll<HTMLElement>(".card-chat-lines > *")].map((l) => l.title);
  expect(titles()).toEqual(["", "", ""]);
  // It quotes the host's iMessage too: its mark stays beside the detail.
  chat.chat.threads.set("p", [{ type: "sent", id: "c8", at: 2, to: "p", label: "AD", text: "<!-- yoke:imessage quoted Private. -->\nWhy now?" }]);
  chat.threadTurns.mockReturnValue([{ ...sent, unconfirmed: "n8" }, later]);
  expect(titles()).toEqual([expect.stringMatching(/^Yoke couldn't confirm that AD got this message\./), "", ""]);
  expect([...inboxCardOverlay()!.querySelectorAll(".card-chat-lines > *")].map((l) => l.hasAttribute("data-host-only"))).toEqual([true, false, false]);
  closeInboxCard();
  chat.chat.threads.clear();
});

it("closing a card gives focus back to its Inbox item, also after a redraw replaced it", async () => {
  const { openInboxCard, closeInboxCard } = await import("./inboxCard");
  document.body.innerHTML = '<div id="list"><button data-focus-key="other"></button><button data-focus-key="item"></button></div>';
  const list = document.getElementById("list")!;
  list.querySelector<HTMLButtonElement>('[data-focus-key="item"]')!.focus();
  openInboxCard({ kind: "ask", item: { project: "p", projectName: "Yoke", key: "q1", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?" }, discuss: vi.fn() });
  list.innerHTML = list.innerHTML;
  closeInboxCard();
  await Promise.resolve();
  expect((document.activeElement as HTMLElement).dataset.focusKey).toBe("item");
  document.body.replaceChildren();
});

it("a task held for one reading names a Concierge only where there is one", async () => {
  const { openInboxCard, closeInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const held = { bead: { ...detail.bead, status: "blocked", labels: ["one-reading"] }, comments: [] };
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? held : null));
  const kitchen = app.state.projects[0].kitchen as { host: string; name?: string };
  const says = async () => {
    openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() });
    await vi.waitFor(() => expect(inboxCardOverlay()!.textContent).toContain("held"));
    const words = inboxCardOverlay()!.textContent!;
    closeInboxCard();
    return words;
  };
  expect(await says()).toContain("Concierge");
  kitchen.name = "no-swarm:p";
  try {
    expect(await says()).not.toContain("Concierge");
  } finally {
    delete kitchen.name;
  }
});

it("draws a question's pictures on its card, but not on one whose conversation draws them", async () => {
  const { openInboxCard, closeInboxCard } = await import("./inboxCard");
  const item = { project: "p", projectName: "Yoke", key: "q8", at: 1, who: "vale", text: "<!-- yoke:needs-answer -->\n<!-- yoke:resolved msg-01MA7K4A30SQ542A3WYBX82W3A -->\n![Main chat](data:image/png;base64,iVBORw0KGgo=)\nWhich one?" };
  openInboxCard({ kind: "ask", item, discuss: vi.fn() });
  const body = (await shown()).querySelector(".inbox-card-body")!;
  expect(body.textContent).toContain("Which one? It has a picture, shown below.");
  expect(body.textContent).not.toMatch(/yoke:|data:image/);
  expect(body.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
  closeInboxCard();
  openInboxCard({ kind: "ask", item, card: { card: "ask:p:q7", about: "x" }, discuss: vi.fn() });
  expect((await shown()).querySelector(".inbox-card-body img")).toBeNull();
  closeInboxCard();
});
