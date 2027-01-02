// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { BeadDetail } from "./boardLogic";
import type { InboxItem } from "./inboxLogic";
import { decodeReply } from "./replyLogic";
import { decodeCardChat, encodeCardChat } from "./cardChatLogic";

const app = vi.hoisted(() => ({ state: { projects: [{ id: "p", name: "Project" }], status: new Map<string, unknown>() }, call: vi.fn() }));
vi.mock("./app", () => app);
const chat = vi.hoisted(() => ({
  savedThread: vi.fn(), sendMessage: vi.fn(async (..._args: unknown[]) => true),
  threadTurns: vi.fn((): import("./thread").Turn[] => []),
  sendToLead: vi.fn(async (..._args: unknown[]) => true), tellConcierge: vi.fn(async () => true),
  chat: { sendError: new Map() },
}));
vi.mock("./chat", () => chat);
const dm = vi.hoisted(() => ({ dmLists: new Map<string, import("./dmLogic").DmList>(), dmName: () => "Sam", refreshDms: vi.fn(async () => {}) }));
vi.mock("./dm", () => dm);
const channel = vi.hoisted(() => ({ channelOfMessage: vi.fn(async (): Promise<string | null> => "private"), forChosenPeople: () => true }));
vi.mock("./components/channelsPanel", () => channel);
const approval = vi.hoisted(() => vi.fn(async () => ({ reached: true, note: "", actor: "Sam" })));
vi.mock("./components/inboxCard", () => ({ approveTaskDetail: approval }));

const detail: BeadDetail = {
  bead: { id: "t1", title: "Release", description: "Full description", status: "blocked", priority: 1, issue_type: "task", labels: ["needs-you"], assignee: "fern", dependencies: [] } as unknown as BeadDetail["bead"],
  comments: [{ author: "fern", text: "Unblock: approve the release.", created_at: "2026-12-23T10:00:00Z" }],
};
const item: InboxItem = { project: "p", projectName: "Project", key: "q1", at: 1, who: "Fern", asker: "fern", text: "May I release this?" };

beforeEach(() => {
  vi.resetModules();
  app.call.mockReset();
  app.call.mockResolvedValue(detail);
  chat.sendMessage.mockClear(); chat.sendToLead.mockClear(); approval.mockClear();
  chat.threadTurns.mockReturnValue([]);
  chat.savedThread.mockReturnValue([]);
  dm.dmLists.clear(); dm.refreshDms.mockClear();
  channel.channelOfMessage.mockResolvedValue("private");
});

it("withholds read dismissal while a task read is loading or failed", async () => {
  const { phoneTask } = await import("./phoneInboxActions");
  const task = () => phoneTask("p", "t1", "Release", "Tasks that need you");
  const read = () => task().actions.find((a) => a.id === "read")!.run("");
  expect(task().canMarkRead).toBe(false);
  app.call.mockResolvedValue({ ...detail, comments: [] });
  await read();
  expect(task().canMarkRead).toBe(true);
  let fail!: (error: Error) => void;
  app.call.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  const pending = read();
  expect(task().canMarkRead).toBe(false);
  fail(new Error("read unavailable"));
  await expect(pending).rejects.toThrow("couldn't be read");
  expect(task().canMarkRead).toBe(false);
  await read();
  expect(task().canMarkRead).toBe(true);
});

it("keeps the card conversation visible after a comment and an agent's answer", async () => {
  chat.threadTurns.mockReturnValue([{
    id: "comment1", at: 2, text: "Please explain", author: { role: "host", name: "Sam" },
    context: encodeCardChat({ card: "ask:p:q1", about: "The release" }),
    replies: [{ key: "answer1", at: 3, from: "Fern", text: "Use Tuesday.", isFinal: true }],
  } as unknown as import("./thread").Turn]);
  const { phoneChat } = await import("./phoneInboxActions");
  const entry = phoneChat(item, "Needs you")!;
  expect(entry.title).toContain("May I release this?");
  expect(entry.body).toContain("Please explain");
  expect(entry.body).toContain("Use Tuesday.");
});

it("uses the Mac's channel and card conversation for a comment, and the same approval words", async () => {
  const { phoneChat } = await import("./phoneInboxActions");
  const entry = phoneChat(item, "Needs you")!;
  await entry.actions.find((a) => a.id === "comment")!.run("Please explain");
  expect(chat.sendToLead.mock.calls[0][3]).toBe("private");
  expect(decodeCardChat(chat.sendToLead.mock.calls[0][2] as string)?.card).toBe("ask:p:q1");
  await entry.actions.find((a) => a.id === "approve")!.run("");
  expect(chat.sendMessage.mock.calls[0][1]).toBe("@fern Approved. Go ahead.");
  expect(chat.sendMessage.mock.calls[0].at(-1)).toBe("private");
  channel.channelOfMessage.mockResolvedValue(null);
  await expect(entry.actions.find((a) => a.id === "approve")!.run("")).rejects.toThrow("Nothing was sent");
  expect(chat.sendMessage).toHaveBeenCalledTimes(1);
});

it("a mention comment quotes the real event in its reply thread", async () => {
  chat.savedThread.mockReturnValue([{ type: "posted", id: "q1", at: 1, text: item.text, file: "q.md" }]);
  const { phoneChat } = await import("./phoneInboxActions");
  await phoneChat(item, "Mentions")!.actions[0].run("My reply");
  expect(decodeReply(chat.sendMessage.mock.calls[0][2] as string)).toMatchObject({ id: "q1", source: "posted|q1", text: item.text });
});

it.each(["sent", "bot"] as const)("a phone comment on a %s mention uses the chat reply source", async (kind) => {
  const events: import("./thread").ChatEvent[] = kind === "sent"
    ? [{ type: "sent", id: "q1", at: 1, text: "@fern, @Sam: what do you think?", to: "p", label: "Fern", cook: "fern", author: { role: "guest", id: "pat", name: "Pat" } }]
    : [{ type: "bot", id: "q1", at: 1, alias: "grok", role: "me", from: "me", text: "Question" }, { type: "bot", id: "q1", at: 2, alias: "grok", role: "bot", from: "Grok", text: "@Sam: what do you think?" }];
  chat.savedThread.mockReturnValue(events);
  const source = events.at(-1)!;
  const { sourceAt, sourceAnchor } = await import("./replySources");
  const expected = sourceAt(events, kind === "sent" ? "q1" : "q1#0")!;
  const { phoneChat } = await import("./phoneInboxActions");
  await phoneChat({ ...item, at: source.at, text: "text" in source ? source.text : "" }, "Mentions")!.actions.find((a) => a.id === "comment")!.run("My reply");
  const quoted = decodeReply(chat.sendMessage.mock.calls[0][2] as string)!;
  expect(quoted, "the phone must use the chat's source identity and quote").toEqual(expected);
  expect(sourceAnchor(events, quoted)).toBe(kind === "sent" ? "q1" : "q1#0");
});

it("comments on an agent-log mention through its source Inbox discussion", async () => {
  const source: import("./thread").ChatEvent = { type: "agent_chat", id: "q1", at: 1, from: { name: "Fern", project: "p" }, to: { name: "AP", project: "p" }, text: "@Sam: which planting date?" };
  chat.savedThread.mockReturnValue([source]);
  const { phoneChat } = await import("./phoneInboxActions");
  await phoneChat({ ...item, text: source.text, agent: true }, "Mentions")!.actions.find((a) => a.id === "comment")!.run("Use Tuesday.");
  expect(chat.sendToLead).toHaveBeenCalledWith(app.state.projects[0], "Use Tuesday.", expect.any(String), "private");
  expect(decodeCardChat(chat.sendToLead.mock.calls[0][2] as string)).toEqual({ card: "ask:p:q1", about: "Fern asks: @Sam: which planting date?" });
  expect(chat.sendMessage).not.toHaveBeenCalled();
  chat.threadTurns.mockReturnValue([{
    id: "comment1", at: 2, text: "Use Tuesday.", author: { role: "host", name: "Sam" },
    context: chat.sendToLead.mock.calls[0][2],
    replies: [{ key: "answer1", at: 3, from: "Fern", text: "Tuesday is booked.", isFinal: true }],
  } as unknown as import("./thread").Turn]);
  const updated = phoneChat({ ...item, text: source.text, agent: true }, "Mentions")!;
  expect(updated.body, "the mention must show its sent comment").toContain("Use Tuesday.");
  expect(updated.body).toContain("Tuesday is booked.");
});

it("names embedded images before shortening message and DM preview titles", async () => {
  const { phoneChat, phoneDm } = await import("./phoneInboxActions");
  const text = `![The plan](data:image/png;base64,${"AQID".repeat(100)})`;
  expect(phoneChat({ ...item, text }, "Mentions")!.title).toBe("Fern: [Image: The plan]");
  expect(phoneDm({ project: "p", projectName: "Project", with: "sam", who: "Sam", text, at: 1, unread: 1 }).title).toBe("Sam: [Image: The plan]");
});

it("remembers only source metadata and rereads a known item after the Mac window reloads", async () => {
  const data = new Map<string, string>();
  const store = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } };
  const { phoneChat, rememberPhoneInbox, restorePhoneInbox, forgetPhoneInbox } = await import("./phoneInboxActions");
  chat.savedThread.mockReturnValue([{ type: "posted", id: item.key, at: item.at, text: item.text, file: "message.md" }]);
  const entry = phoneChat(item, "Mentions")!;
  rememberPhoneInbox(entry, store);
  expect([...data.values()].join("")).not.toContain(item.text);
  chat.savedThread.mockReturnValue([{ type: "posted", id: item.key, at: item.at, text: "Fresh full message", file: "message.md" }]);
  expect(restorePhoneInbox(entry.id, store)?.body).toBe("Fresh full message");
  expect(entry.refresh?.()?.body).toBe("Fresh full message");
  chat.savedThread.mockReturnValue([]);
  expect(entry.refresh?.()).toBeNull();
  expect(restorePhoneInbox(entry.id, store)).toBeNull();
  chat.savedThread.mockReturnValue([{ type: "posted", id: item.key, at: item.at + 1, text: "Fresh full message", file: "message.md" }]);
  expect(restorePhoneInbox(entry.id, store)?.body).toBe("Fresh full message");
  expect(restorePhoneInbox("never-published", store)).toBeNull();
  forgetPhoneInbox(store);
  expect(restorePhoneInbox(entry.id, store)).toBeNull();
});

it("shows task comments and refuses an approval when the task's note changed", async () => {
  const { phoneTask } = await import("./phoneInboxActions");
  await phoneTask("p", "t1", "Release", "Tasks that need you").actions.find((a) => a.id === "read")!.run("");
  const entry = phoneTask("p", "t1", "Release", "Tasks that need you");
  expect(entry.body).toContain("Full description");
  expect(entry.body).toContain("Unblock: approve the release.");
  const act = entry.actions.find((a) => a.id === "approve")!;
  expect(act).toBeDefined();
  app.call.mockResolvedValue({ ...detail, comments: [...detail.comments, { author: "fern", text: "A different note", created_at: null }] });
  await expect(act.run("")).rejects.toThrow("task changed");
  expect(approval).not.toHaveBeenCalled();
});

it("a current task approval uses the shared Mac approval handler", async () => {
  const { phoneTask } = await import("./phoneInboxActions");
  await phoneTask("p", "t1", "Release", "Tasks that need you").actions.find((a) => a.id === "read")!.run("");
  await phoneTask("p", "t1", "Release", "Tasks that need you").actions.find((a) => a.id === "approve")!.run("");
  expect(approval).toHaveBeenCalledExactlyOnceWith(app.state.projects[0], detail);
});

it.each(["open", "merged", "closed"])("checks the Mac's %s PR state before a single-PR approval", async (state) => {
  const current = { ...detail, comments: [{ author: "fern", text: "Unblock: approve merging https://github.com/yoke-is/yoke/pull/52.", created_at: "now" }] };
  app.call.mockImplementation(async (command: string) => command === "pull_request" ? { state } : current);
  const { phoneTask } = await import("./phoneInboxActions");
  await phoneTask("p", "t1", "Release", "Merge approvals").actions.find((a) => a.id === "read")!.run("");
  const act = phoneTask("p", "t1", "Release", "Merge approvals").actions.find((a) => a.id === "approve")!;
  if (state === "open") { expect(act).toBeDefined(); await act.run(""); expect(approval).toHaveBeenCalledOnce(); }
  else { expect(act).toBeUndefined(); expect(approval).not.toHaveBeenCalled(); }
  expect(app.call).toHaveBeenCalledWith("pull_request", { id: "p", repo: "yoke-is/yoke", number: 52 });
});

it("shows every named PR state and refuses an approval if one changed after reading", async () => {
  const current = { ...detail, comments: [{ author: "fern", text: "Unblock: approve merging https://github.com/yoke-is/yoke/pull/52 and https://github.com/yoke-is/yoke/pull/53.", created_at: "now" }] };
  let second = "closed";
  app.call.mockImplementation(async (command: string, args?: { number?: number }) => command === "pull_request" ? { repo: "yoke-is/yoke", state: args?.number === 52 ? "open" : second } : current);
  const { phoneTask } = await import("./phoneInboxActions");
  await phoneTask("p", "t1", "Release", "Merge approvals").actions.find((a) => a.id === "read")!.run("");
  const shown = phoneTask("p", "t1", "Release", "Merge approvals");
  expect(shown.body).toContain("yoke-is/yoke #52 · open");
  expect(shown.body).toContain("yoke-is/yoke #53 · closed");
  second = "merged";
  await expect(shown.actions.find((a) => a.id === "approve")!.run("")).rejects.toThrow("pull requests changed");
  expect(approval).not.toHaveBeenCalled();
});

it("can approve the actual saved task after commenting without an extra manual refresh", async () => {
  let saved = detail;
  app.call.mockImplementation(async (command: string) => {
    if (command === "bead_write") {
      saved = { ...detail, comments: [...detail.comments, { author: "Sam", text: "My note", created_at: "saved-at" }] };
      return "Sam";
    }
    return saved;
  });
  const { phoneTask } = await import("./phoneInboxActions");
  await phoneTask("p", "t1", "Release", "Tasks that need you").actions.find((a) => a.id === "read")!.run("");
  await phoneTask("p", "t1", "Release", "Tasks that need you").actions.find((a) => a.id === "comment")!.run("My note");
  await phoneTask("p", "t1", "Release", "Tasks that need you").actions.find((a) => a.id === "approve")!.run("");
  expect(approval).toHaveBeenCalledExactlyOnceWith(app.state.projects[0], saved);
});

it("reads a whole direct conversation only when opened, then marks exactly that copy read", async () => {
  const messages = [
    { id: "old", from: "sam", to: "me", text: "First question", at: 1, when: 10, delivered: true },
    { id: "new", from: "sam", to: "me", text: "Second question", at: 2, when: 20, delivered: true },
  ];
  dm.dmLists.set("p", { me: "me", conversations: [{ with: "sam", unread: 2, last: messages[1] }] });
  app.call.mockImplementation(async (command: string) => command === "dm_conversation" ? { me: "me", messages } : null);
  const { phoneDm } = await import("./phoneInboxActions");
  const item = { project: "p", projectName: "Project", with: "sam", who: "Sam", text: "Second question", at: 20, unread: 2 };
  const preview = phoneDm(item);
  expect(app.call).not.toHaveBeenCalled();
  expect(preview.actions.some((a) => a.id === "comment")).toBe(false);
  await preview.actions.find((a) => a.id === "read")!.run("");
  const opened = phoneDm(item, true);
  expect(opened.body).toContain("First question");
  expect(opened.body).toContain("Second question");
  expect(app.call).not.toHaveBeenCalledWith("dm_read", expect.anything());
  await opened.actions.find((a) => a.id === "seen")!.run("");
  expect(app.call).toHaveBeenCalledWith("dm_read", { id: "p", with: "sam", at: 20 });
});

it("a question inside an existing card continues that discussion without a blanket Approve", async () => {
  const { phoneChat } = await import("./phoneInboxActions");
  const entry = phoneChat(item, "Needs you", { card: "task:p:t1", about: "The task" })!;
  expect(entry.actions.some((a) => a.id === "approve")).toBe(false);
  await entry.actions.find((a) => a.id === "comment")!.run("My answer");
  expect(decodeCardChat(chat.sendToLead.mock.calls[0][2] as string)?.card).toBe("task:p:t1");
});


it.each(["close", "expire", "reset"])("releases full reads when the last view ends by %s", async (end) => {
  const actions = await import("./phoneInboxActions");
  const { phoneInbox } = await import("./phoneInboxLogic");
  const messages = [{ id: "old", from: "sam", to: "me", text: "Earlier full history", at: 1, when: 10, delivered: true }, { id: "new", from: "sam", to: "me", text: "Preview", at: 2, when: 20, delivered: true }];
  dm.dmLists.set("p", { me: "me", conversations: [{ with: "sam", unread: 2, last: messages[1] }] });
  app.call.mockImplementation(async (command: string) => command === "dm_conversation" ? { me: "me", messages } : detail);
  const inbox = phoneInbox(() => [actions.phoneTask("p", "t1", "Release", "Tasks that need you"), actions.phoneDm({ project: "p", projectName: "Project", with: "sam", who: "Sam", text: "Preview", at: 20, unread: 2 })], { release: actions.releasePhoneInbox, forget: actions.forgetPhoneInbox });
  for (const item of inbox.items()) await inbox.act({ item: item.id, revision: item.revision, action: "open", view: item.id });
  expect(inbox.items()[0].body).toContain("Full description");
  expect(inbox.items()[1].body).toContain("Earlier full history");
  if (end === "close") {
    for (const item of inbox.items()) await inbox.act({ item: item.id, revision: item.revision, action: "close", view: item.id });
  } else if (end === "reset") inbox.clear();
  else { vi.spyOn(Date, "now").mockReturnValue(Date.now() + 90_001); }
  try {
    expect(inbox.items()[0].body).not.toContain("Full description");
    expect(inbox.items()[1].body).not.toContain("Earlier full history");
  } finally { vi.restoreAllMocks(); }
});

it("a newer unopened DM publishes its preview without the old read marker", async () => {
  const { phoneDm } = await import("./phoneInboxActions");
  const old = { id: "old", from: "sam", to: "me", text: "Earlier history", at: 1, when: 10, delivered: true };
  dm.dmLists.set("p", { me: "me", conversations: [{ with: "sam", unread: 1, last: old }] });
  app.call.mockResolvedValue({ me: "me", messages: [old] });
  const item = { project: "p", projectName: "Project", with: "sam", who: "Sam", text: old.text, at: old.when, unread: 1 };
  await phoneDm(item).actions.find((a) => a.id === "read")!.run("");
  const next = { ...old, id: "new", text: "New preview", when: 20 };
  dm.dmLists.set("p", { me: "me", conversations: [{ with: "sam", unread: 2, last: next }] });
  const preview = phoneDm({ ...item, text: next.text, at: next.when });
  expect(preview.body).toBe("New preview");
  expect(preview.actions.some((a) => a.id === "seen")).toBe(false);
});


it("keeps a reply editor mounted while a new DM is being reread", async () => {
  const { phoneDm } = await import("./phoneInboxActions");
  const { phoneInbox } = await import("./phoneInboxLogic");
  const { inboxView, keepInboxEditor } = await import("./mobile/inbox");
  const { newInbox } = await import("./mobile/inboxLogic");
  const old = { id: "old", from: "sam", to: "me", text: "Earlier history", at: 1, when: 10, delivered: true };
  dm.dmLists.set("p", { me: "me", conversations: [{ with: "sam", unread: 1, last: old }] });
  app.call.mockResolvedValue({ me: "me", messages: [old] });
  let item = { project: "p", projectName: "Project", with: "sam", who: "Sam", text: old.text, at: old.when, unread: 1 };
  const inbox = phoneInbox(() => [phoneDm(item)]);
  let copy = inbox.items()[0];
  await inbox.act({ item: copy.id, revision: copy.revision, action: "open", view: "phone" });
  copy = inbox.items()[0];
  const state = { ...newInbox(), selected: copy, draft: "A reply I am typing", opened: true };
  const act = { openItem: vi.fn(), closeItem: vi.fn(), draft: vi.fn(), inboxAction: vi.fn(), withdrawInbox: vi.fn(), rowAction: vi.fn(), filterInbox: vi.fn(), openChat: vi.fn() };
  const page = document.createElement("div");
  page.append(inboxView([copy], state, act)); document.body.append(page);
  const box = page.querySelector("textarea")!; box.focus();
  let finish!: (value: unknown) => void;
  app.call.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const next = { ...old, id: "new", text: "A new message", when: 20 };
  dm.dmLists.set("p", { me: "me", conversations: [{ with: "sam", unread: 2, last: next }] });
  item = { ...item, text: next.text, at: next.when };
  try {
    copy = inbox.items()[0];
    const updated = document.createElement("div");
    updated.append(inboxView([copy], { ...state, selected: copy }, act));
    expect(keepInboxEditor(page, updated), "a changed DM source must keep the editor mounted").toBe(true);
    expect(page.querySelector("textarea")).toBe(box);
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe(state.draft);
    expect(copy.actions.some((a) => a.id === "seen")).toBe(false);
  } finally { finish({ me: "me", messages: [old, next] }); page.remove(); }
});

it("keeps a task comment field published during a refresh but withholds approval", async () => {
  const { phoneTask } = await import("./phoneInboxActions");
  await phoneTask("p", "t1", "Release", "Tasks that need you").actions[0].run("");
  let finish!: (value: unknown) => void;
  app.call.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const reading = phoneTask("p", "t1", "Release", "Tasks that need you").actions[0].run("");
  try {
    const during = phoneTask("p", "t1", "Release", "Tasks that need you");
    expect(during.body).toContain("Full description");
    expect(during.actions.some((a) => a.id === "comment"), "refreshing task details must keep its editor").toBe(true);
    expect(during.actions.some((a) => a.id === "approve")).toBe(false);
  } finally { finish(detail); await reading; }
});


it("keeps a same-copy DM read action stable across repeated heartbeat refreshes", async () => {
  const { phoneDm } = await import("./phoneInboxActions");
  const old = { id: "old", from: "sam", to: "me", text: "History", at: 1, when: 10, delivered: true };
  dm.dmLists.set("p", { me: "me", conversations: [{ with: "sam", unread: 1, last: old }] });
  app.call.mockResolvedValue({ me: "me", messages: [old] });
  const item = { project: "p", projectName: "Project", with: "sam", who: "Sam", text: old.text, at: old.when, unread: 1 };
  await phoneDm(item).actions[0].run("");
  const before = phoneDm(item, true).actions.map((a) => a.id);
  const now = Date.now();
  let finish!: (value: unknown) => void;
  try {
    for (const seconds of [5, 10, 15]) {
      vi.spyOn(Date, "now").mockReturnValue(now + seconds * 1000);
      app.call.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
      const refreshed = phoneDm(item, true);
      try { expect(refreshed.actions.map((a) => a.id), "a same-copy refresh must preserve published read/reply capabilities").toEqual(before); }
      finally { finish({ me: "me", messages: [old] }); await Promise.resolve(); }
    }
  } finally { vi.restoreAllMocks(); }
});

it("drops reopened Mac-only sources and rejects a pending action after classification", async () => {
  const { phoneChat, rememberPhoneInbox, restorePhoneInbox } = await import("./phoneInboxActions");
  const source = { type: "posted", id: item.key, at: item.at, text: item.text, file: "message.md" };
  chat.savedThread.mockReturnValue([source]);
  const entry = phoneChat(item, "Mentions")!;
  const data = new Map<string, string>();
  const store = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } };
  rememberPhoneInbox(entry, store);
  let finish!: (channel: string) => void;
  channel.channelOfMessage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = entry.actions.find((a) => a.id === "comment")!.run("An ordinary reply");
  chat.savedThread.mockReturnValue([{ type: "sent", id: item.key, at: 1, text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nMac-only words', to: "p", label: "AD" }]);
  expect(phoneChat(item, "Mentions")).toBeNull();
  expect(entry.refresh?.()).toBeNull();
  expect(restorePhoneInbox(entry.id, store)).toBeNull();
  finish("private");
  await expect(pending).rejects.toThrow("only on the Mac");
  await expect(entry.actions.find((a) => a.id === "comment")!.run("Another reply")).rejects.toThrow("only on the Mac");
  expect(chat.sendMessage).not.toHaveBeenCalled();
  expect(chat.sendToLead).not.toHaveBeenCalled();
});

it("omits Mac-only discussion lines from an ordinary phone card", async () => {
  const { phoneChat } = await import("./phoneInboxActions");
  chat.savedThread.mockReturnValue([{ type: "sent", id: "private-line", at: 2, text: '<!-- yoke:imessage quoted {} -->\nMac-only discussion', to: "p", label: "AD" }]);
  chat.threadTurns.mockReturnValue([
    { id: "private-line", at: 2, text: "Mac-only discussion", author: { role: "host", name: "Sam" }, context: encodeCardChat({ card: "ask:p:q1", about: "Question" }), replies: [{ key: "reply|private-line|answer.md", at: 3, from: "Fern", text: "Mac-only answer", isFinal: true }] },
    { id: "ordinary-line", at: 4, text: "Ordinary discussion", author: { role: "host", name: "Sam" }, context: encodeCardChat({ card: "ask:p:q1", about: "Question" }), replies: [{ key: "reply|ordinary-line|answer.md", at: 5, from: "Fern", text: "Ordinary answer", isFinal: true }] },
  ] as unknown as import("./thread").Turn[]);
  const entry = phoneChat(item, "Needs you")!;
  expect(entry.body).toContain("Ordinary discussion");
  expect(entry.body).toContain("Ordinary answer");
  expect(entry.body).not.toContain("Mac-only");
});

it("releases an open phone view when its source becomes Mac-only", async () => {
  const { phoneChat } = await import("./phoneInboxActions");
  const { phoneInbox } = await import("./phoneInboxLogic");
  chat.savedThread.mockReturnValue([{ type: "posted", id: item.key, at: item.at, text: item.text, file: "message.md" }]);
  const inbox = phoneInbox(() => { const entry = phoneChat(item, "Mentions"); return entry ? [entry] : []; });
  const copy = inbox.items()[0];
  await inbox.act({ item: copy.id, revision: copy.revision, action: "open", view: "phone" });
  expect(inbox.items()[0].views).toEqual(["phone"]);
  chat.savedThread.mockReturnValue([{ type: "sent", id: item.key, at: 1, text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nMac-only words', to: "p", label: "AD" }]);
  expect(inbox.items()).toEqual([]);
  await expect(inbox.act({ item: copy.id, revision: copy.revision, action: "comment", text: "Reply" })).rejects.toThrow("changed on the Mac");
  expect(chat.sendMessage).not.toHaveBeenCalled();
});

it("gives a question's row its words, its recommendation and an Approve only when the row shows all of it", async () => {
  const { phoneChat } = await import("./phoneInboxActions");
  const quick = (text: string) => phoneChat({ ...item, text }, "Needs you")!.actions.find((a) => a.id === "approve")?.quick;
  const entry = phoneChat({ ...item, text: "Take same-day orders?\nI recommend we say no." }, "Needs you")!;
  expect(entry).toMatchObject({ from: "Fern asks", ask: "Take same-day orders?", line: "I recommend we say no.", at: 1 });
  expect(entry.actions.find((a) => a.id === "approve")?.quick).toBe(true);
  expect(quick("May I run this?\n```\nrm -r build\n```")).toBeUndefined();
  expect(quick(`Take same-day orders?\nI recommend ${"a longer wait ".repeat(20)}.`)).toBeUndefined();
  expect(phoneChat({ ...item, text: "Hello @Sam" }, "Mentions")).toMatchObject({ ask: "Fern", line: "Hello @Sam" });
});

it("names the chat message an item came from, and none for an agents' log line", async () => {
  const { phoneChat } = await import("./phoneInboxActions");
  chat.savedThread.mockReturnValue([{ type: "posted", id: "q1", at: 1, file: "q1", text: item.text }]);
  expect(phoneChat(item, "Needs you")!.chat).toEqual({ project: "p", message: "q1" });
  chat.savedThread.mockReturnValue([{ type: "agent_chat", id: "q1", at: 1, text: item.text }]);
  expect(phoneChat(item, "Mentions")!.chat).toBeUndefined();
});

it("keeps a task's approval off its row: its note and pull requests are read first", async () => {
  const { phoneTask } = await import("./phoneInboxActions");
  const task = () => phoneTask("p", "t1", "Release", "Merge approvals", undefined, 7);
  expect(task()).toMatchObject({ from: "Approval", at: 7 });
  await task().actions.find((a) => a.id === "read")!.run("");
  expect(task().actions.find((a) => a.id === "approve")).toBeDefined();
  expect(task().actions.some((a) => a.quick)).toBe(false);
  expect(task().refresh!()).toMatchObject({ at: 7 });
});
