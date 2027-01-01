// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { ringFor } from "../ringLogic";

const m = vi.hoisted(() => ({
  sendMessage: vi.fn(async (..._a: unknown[]) => true),
  sendDmTo: vi.fn(async (_p: string, _to: string, _text: string): Promise<string | null> => null),
  openDm: vi.fn(),
  readDm: vi.fn(async (_p: string, _w: string): Promise<unknown> => ({ me: "me", messages: [] })),
  refreshDms: vi.fn(async () => {}),
  markReadWith: vi.fn(async (_p: string, _w: string, _at: number) => true),
  old: [] as string[],
  showChannel: vi.fn(),
  makeGroup: vi.fn(),
  toast: vi.fn(),
  guest: false,
  sendError: new Map<string, string>(),
  dmLists: new Map<string, unknown>([["p", { conversations: [] }]]),
  people: [] as { id: string; name: string }[],
  channels: [] as { id: string; name: string; at: number; people?: string[] }[],
}));
vi.mock("../app", () => ({ call: vi.fn(), state: { selected: "p" }, render: () => draw() }));
vi.mock("../chat", () => ({ chat: { sendError: m.sendError }, sendMessage: m.sendMessage }));
vi.mock("../dm", () => ({ dmLists: m.dmLists, markReadWith: m.markReadWith, openDm: m.openDm, readDm: m.readDm, refreshDms: m.refreshDms, sendDmTo: m.sendDmTo }));
vi.mock("../role", () => ({ isGuestIn: () => m.guest }));
vi.mock("../sketchDm", () => ({ dmPeople: () => m.people, andList: (n: string[]) => (n.length < 2 ? n.join("") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`) }));
vi.mock("./dmPanel", () => ({ dmLine: (x: { text: string }) => Object.assign(document.createElement("li"), { textContent: x.text }) }));
vi.mock("./toast", () => ({ toast: m.toast }));
vi.mock("./channelsPanel", () => ({
  showChannel: m.showChannel,
  makeGroup: m.makeGroup,
  channelPeople: () => m.people.map((x) => ({ id: x.id, label: x.name, old: m.old.includes(x.id) })),
  groupWith: (_p: string, ids: string[], name = "") => m.channels.find((c) => c.people?.length === ids.length && ids.every((id) => c.people!.includes(id)) && (!name || c.name === name)),
  channelsOf: () => ({ channels: m.channels, placed: {} }),
}));
const { onUsed } = await import("../called");
const { matching, nameFor, newChatPage, openNewChat, recipients } = await import("./newChat");
const { closeThreadList, newChatShown } = await import("../threadOpen");
const { setCmdReturnSends } = await import("../sendKey");

const p = { id: "p" } as never;
function draw() {
  document.body.replaceChildren(...(newChatShown("p") ? [newChatPage(p)] : []));
}
const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(`.new-chat-page ${s}`)!;
const to = () => $<HTMLInputElement>(".new-chat-find");
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
const type = (words: string) => {
  to().value = words;
  to().dispatchEvent(new Event("input"));
};
const press = (el: HTMLElement, key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  return e.defaultPrevented;
};
const pick = (words: string) => {
  type(words);
  press(to(), "Enter");
};
const offered = () => [...document.querySelectorAll(".new-chat-option")].map((o) => o.textContent);
const tags = () => [...document.querySelectorAll(".new-chat-tag")].map((t) => t.textContent!.replace("×", ""));
const write = (words: string) => {
  $<HTMLTextAreaElement>("textarea").value = words;
  $("textarea").dispatchEvent(new Event("input"));
};
const send = async () => {
  $("form").dispatchEvent(new Event("submit", { cancelable: true }));
  await settle();
};
const shown = () => newChatShown("p");

beforeEach(async () => {
  vi.clearAllMocks();
  m.guest = false;
  m.old = [];
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  m.sendError.clear();
  m.dmLists.set("p", { conversations: [] });
  m.people = [{ id: "b", name: "Bo Ruiz" }, { id: "a", name: "Ana Bell" }];
  m.channels = [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "Engineering", at: 1, people: ["a"] }];
  m.makeGroup.mockImplementation(async (_p: string, name: string, people: string[]) => {
    const made = { id: "new", name, at: 2, people };
    m.channels.push(made);
    return made;
  });
  await openNewChat(p);
  for (const x of document.querySelectorAll<HTMLElement>(".new-chat-untag")) x.click();
  write("");
  type("");
  $<HTMLInputElement>(".new-chat-name").value = "";
  // Whoever the last test left in the field was read once more on opening.
  m.readDm.mockClear();
});

it("lists channels, groups and people, and puts a name that starts with what was typed first", () => {
  const all = recipients(p);
  expect(all.map((r) => `${r.kind} ${r.name}`)).toEqual(["channel General", "group Engineering", "person Ana Bell", "person Bo Ruiz"]);
  const names = (typed: string, picked: typeof all = []) => matching(all, picked, typed).map((r) => r.name);
  expect(names("#gen")).toEqual(["General"]);
  expect(names("@b")).toEqual(["Bo Ruiz", "Ana Bell"]);
  expect(names("ne")).toEqual(["General", "Engineering"]);
  expect(names("", [all[2]]), "one person can be joined only by others").toEqual(["Bo Ruiz"]);
  expect(names("", [all[0]]), "a channel goes alone").toEqual([]);
});

it("opens ready to type in, and Enter adds the top match as a tag", () => {
  expect(document.activeElement).toBe(to());
  type("b");
  expect(offered()).toEqual(["BRBo Ruiz", "ABAna Bell"]);
  expect(document.getElementById(to().getAttribute("aria-activedescendant")!)!.textContent).toContain("Bo Ruiz");
  press(to(), "Enter");
  expect(tags()).toEqual(["BRBo Ruiz"]);
  expect(to().value).toBe("");
  expect(document.activeElement, "ready for another").toBe(to());
  type("");
  press(to(), "ArrowDown");
  press(to(), "Enter");
  expect(tags()).toEqual(["BRBo Ruiz"]);
  pick("ana");
  expect(tags()).toEqual(["BRBo Ruiz", "ABAna Bell"]);
  press(to(), "Enter");
  expect([...document.querySelectorAll<HTMLElement>(".new-chat-tag .member-avatar")].map((x) => x.style.getPropertyValue("--ring"))).toEqual(["b", "a"].map((id) => ringFor({ id, name: "" })));
  expect(document.activeElement, "Enter with nothing typed goes on to the message").toBe($("textarea"));
});

it("moves through the matches with the arrows, and picks one with a press", () => {
  type("b");
  press(to(), "ArrowDown");
  press(to(), "Enter");
  expect(tags()).toEqual(["ABAna Bell"]);
  type("bo");
  $(".new-chat-option").click();
  expect(tags()).toEqual(["ABAna Bell", "BRBo Ruiz"]);
});

it("takes a tag off with its x, or with Backspace in the empty field", () => {
  pick("ana");
  pick("bo");
  $(".new-chat-untag").click();
  expect(tags()).toEqual(["BRBo Ruiz"]);
  type("x");
  press(to(), "Backspace");
  expect(tags()).toEqual(["BRBo Ruiz"]);
  type("");
  press(to(), "Backspace");
  expect(tags()).toEqual([]);
});

it("doesn't pick on the Return that takes an input method's word", () => {
  type("bo");
  press(to(), "Enter", { keyCode: 229 });
  expect(tags()).toEqual([]);
});

it("says so when nothing matches, and why a channel takes no one else", () => {
  type("zz");
  expect($(".new-chat-none").textContent).toBe("No matches");
  pick("gen");
  type("ana");
  expect($(".new-chat-none").textContent).toBe("A message to #General goes only there. Remove it to write to someone else.");
});

it("shows the past conversation with one person, reads it again when it changes, and hides it for two", async () => {
  m.readDm.mockResolvedValueOnce({ me: "me", messages: [{ id: "1", text: "Morning" }] });
  pick("ana");
  await settle();
  expect(m.readDm).toHaveBeenCalledWith("p", "a");
  expect($(".new-chat-past").textContent).toBe("Morning");
  draw();
  expect(m.readDm).toHaveBeenCalledTimes(1);
  m.dmLists.set("p", { conversations: [{ with: "a", last: { id: "2" } }] });
  m.readDm.mockResolvedValueOnce({ me: "me", messages: [{ id: "1", text: "Morning" }, { id: "2", text: "There?" }] });
  draw();
  await settle();
  expect($(".new-chat-past").textContent).toBe("MorningThere?");
  pick("bo");
  expect($(".new-chat-past").textContent).toBe("");
});

/** Follows where the past conversation is scrolled to, in a list 500 px tall. */
function scrolls() {
  const list = $(".new-chat-past");
  let top = 0;
  Object.defineProperties(list, {
    scrollHeight: { configurable: true, get: () => 500 },
    scrollTop: { configurable: true, get: () => top, set: (v: number) => { top = v; } },
  });
  return list;
}

it("shows the newest again on coming back, and leaves someone reading back where they are", async () => {
  const list = scrolls();
  m.readDm.mockResolvedValue({ me: "me", messages: [{ id: "1", text: "Morning", from: "a", when: 5 }] });
  pick("ana");
  await settle();
  expect(list.scrollTop).toBe(500);
  list.scrollTop = 40;
  draw();
  m.dmLists.set("p", { conversations: [{ with: "a", unread: 0 }] });
  draw();
  await settle();
  expect(list.scrollTop, "a redraw").toBe(40);
  closeThreadList();
  draw();
  list.scrollTop = 0;
  await openNewChat(p);
  await settle();
  expect(list.scrollTop, "back from another view").toBe(500);
  closeThreadList();
  draw();
  list.scrollTop = 0;
  m.people = [{ id: "a", name: "Ana Bell-Ito" }];
  await openNewChat(p);
  await settle();
  expect(list.scrollTop, "back after their name changed").toBe(500);
  m.readDm.mockResolvedValue({ me: "me", messages: [] });
});

it("keeps what it read when a later read fails, and reads again a few seconds later", async () => {
  m.readDm.mockResolvedValueOnce({ me: "me", messages: [{ id: "1", text: "Morning" }] });
  pick("ana");
  await settle();
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    m.dmLists.set("p", { conversations: [{ with: "a", last: { id: "2" } }] });
    m.readDm.mockRejectedValueOnce(new Error("disk"));
    draw();
    await vi.advanceTimersByTimeAsync(4000);
    draw();
    expect(m.readDm).toHaveBeenCalledTimes(2);
    expect($(".new-chat-past").textContent).toBe("Morning");
    m.readDm.mockResolvedValueOnce({ me: "me", messages: [{ id: "1", text: "Morning" }, { id: "2", text: "There?" }] });
    await vi.advanceTimersByTimeAsync(2000);
    expect($(".new-chat-past").textContent).toBe("MorningThere?");
  } finally {
    vi.useRealTimers();
  }
});

it("marks what it shows as read, once, and only with Yoke in front", async () => {
  m.readDm.mockResolvedValueOnce({ me: "me", messages: [{ id: "1", text: "Morning", from: "b", when: 5 }, { id: "2", text: "Hi", from: "me", when: 9 }] });
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  pick("bo");
  await settle();
  expect(m.markReadWith, "in the background").not.toHaveBeenCalled();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  draw();
  await settle();
  draw();
  await settle();
  expect(m.markReadWith.mock.calls).toEqual([["p", "b", 5]]);
});

it("doesn't mark a conversation read that arrives after New chat was left", async () => {
  let late = (_: unknown) => {};
  m.readDm.mockImplementationOnce(() => new Promise((r) => { late = r; }));
  m.people.push({ id: "c", name: "Cy Dunn" });
  pick("cy");
  closeThreadList();
  draw();
  late({ me: "me", messages: [{ id: "1", text: "Morning", from: "c", when: 5 }] });
  await settle();
  expect(m.markReadWith).not.toHaveBeenCalled();
});

it.each([["starts", ["ana", "bo"], "Starts a group with them."], ["chose", ["eng"], "Goes in Engineering."]] as const)("says who can't read a group it %s until they update", (_, names, goes) => {
  m.old = ["a"];
  for (const n of names) pick(n);
  expect($(".new-chat-goes").textContent).toBe(`${goes} The project's agents can read it. Ana Bell can't read this until they open this project in the newest Yoke for Mac.`);
});

it("never shows one person's messages under another", async () => {
  let late = (_: unknown) => {};
  m.readDm.mockImplementationOnce(() => new Promise((r) => { late = r; }));
  pick("ana");
  press(to(), "Backspace");
  pick("bo");
  await settle();
  late({ me: "me", messages: [{ id: "1", text: "For Ana" }] });
  await settle();
  expect($(".new-chat-past").textContent).toContain("start of your conversation with Bo Ruiz");
});

it("says when the past conversation can't be read", async () => {
  m.readDm.mockRejectedValueOnce(new Error("disk"));
  pick("ana");
  await settle();
  expect($(".new-chat-past").textContent).toBe("Yoke couldn't read this conversation. Try again, and use Report a problem if it keeps happening.");
});

it("sends to one person and opens the conversation", async () => {
  pick("ana");
  write("Lunch?");
  await send();
  expect(m.sendDmTo.mock.calls).toEqual([["p", "a", "Lunch?"]]);
  expect(m.openDm).toHaveBeenCalledWith("p", "a");
  expect(shown()).toBe(false);
});

it("starts one group for several people, under the name given", async () => {
  expect($(".new-chat-name").hidden).toBe(true);
  pick("ana");
  expect($(".new-chat-name").hidden).toBe(true);
  pick("bo");
  expect($(".new-chat-name").hidden).toBe(false);
  expect($(".new-chat-goes").textContent).toBe("Starts a group with them. You, they and the project's agents can read it.");
  $<HTMLInputElement>(".new-chat-name").value = " Launch  crew ";
  write("Lunch?");
  await send();
  expect(m.makeGroup.mock.calls).toEqual([["p", "Launch crew", ["a", "b"]]]);
  expect(m.sendMessage.mock.calls[0][6]).toBe("new");
  expect(m.sendDmTo).not.toHaveBeenCalled();
  expect(m.showChannel).toHaveBeenCalledWith("p", "new");
});

it("names the group after its people when nobody does, and uses the one already there", async () => {
  pick("ana");
  pick("bo");
  write("Lunch?");
  m.sendMessage.mockResolvedValueOnce(false);
  await send();
  expect(m.makeGroup.mock.calls[0][1]).toBe("Ana Bell and Bo Ruiz");
  expect($(".channel-error").textContent).toBe("Yoke couldn't send that.");
  expect($(".new-chat-goes").textContent).toBe("Goes in Ana Bell and Bo Ruiz, the group you already have with them. You, they and the project's agents can read it.");
  await send();
  expect(m.makeGroup, "a second press makes no second group").toHaveBeenCalledTimes(1);
  expect(m.sendMessage.mock.calls[1][7]).toBe(m.sendMessage.mock.calls[0][7]);
});

it("keeps a group's name short and its own", () => {
  expect(nameFor(["Ana Bell", "Bo Ruiz"], ["ana bell and bo ruiz"])).toBe("Ana Bell and Bo Ruiz 2");
  expect(nameFor(["Anastasia Bellweather", "Bo Ruiz-Hernandez"], [])).toBe("Anastasia and Bo");
  expect(nameFor(["Anastasia B", "Bartholomew C", "Christopher D", "Dominique E"], [])).toBe("Anastasia and 3 others");
  expect(nameFor([`${"x".repeat(50)} B`, "Bo"], [])).toBe("2 people");
});

it("says why the group couldn't be made, and keeps the words", async () => {
  m.makeGroup.mockRejectedValueOnce({ kind: "invalid", message: "A project can have at most 50 channels." });
  pick("ana");
  pick("bo");
  write("Lunch?");
  await send();
  expect($(".channel-error").textContent).toContain("at most 50 channels");
  expect(m.sendMessage).not.toHaveBeenCalled();
  expect($<HTMLTextAreaElement>("textarea").value).toBe("Lunch?");
});

it("sends an invited person's message to each, and a second press only to those it didn't reach", async () => {
  m.guest = true;
  m.sendDmTo.mockImplementation(async (_p, id) => (id === "b" && m.sendDmTo.mock.calls.length < 3 ? "Offline." : null));
  pick("ana");
  pick("bo");
  expect($(".new-chat-name").hidden).toBe(true);
  expect($(".new-chat-goes").textContent).toBe("Each person gets their own direct message.");
  write("Lunch?");
  await send();
  expect($(".channel-error").textContent).toBe("Sent to Ana Bell. Not sent to Bo Ruiz: Offline.");
  expect(tags()).toEqual(["BRBo Ruiz"]);
  await send();
  expect(m.sendDmTo.mock.calls.map((c) => c[1])).toEqual(["a", "b", "b"]);
  expect(m.makeGroup).not.toHaveBeenCalled();
  expect(shown()).toBe(false);
});

it("sends to a channel or group and opens it, counting only a message that went", async () => {
  const count = vi.fn();
  onUsed(count);
  pick("eng");
  await send();
  expect(m.sendMessage, "nothing written").not.toHaveBeenCalled();
  write("Ship it");
  m.sendMessage.mockImplementationOnce(async () => {
    m.sendError.set("p", "That channel is gone.");
    return false;
  });
  await send();
  expect($(".channel-error").textContent).toBe("That channel is gone.");
  expect(m.sendError.has("p")).toBe(false);
  expect(count).not.toHaveBeenCalled();
  await send();
  expect(m.sendMessage.mock.calls[1].slice(1, 7)).toEqual(["Ship it", undefined, false, "Ship it", [], "c1"]);
  expect(m.sendMessage.mock.calls[1][9], "answers no agent's question").toBe(true);
  expect(count.mock.calls).toEqual([["message_sent"]]);
  expect(m.showChannel).toHaveBeenCalledWith("p", "c1");
  onUsed(null);
});

it("sends the same words to the same place again as a new message, once the first went", async () => {
  for (const sent of [1, 2]) {
    pick("gen");
    write("Thanks");
    await send();
    expect(m.showChannel).toHaveBeenCalledTimes(sent);
    closeThreadList();
    draw();
    await openNewChat(p);
  }
  const [first, second] = m.sendMessage.mock.calls;
  expect([first[1], first[6]]).toEqual(["Thanks", "general"]);
  expect([second[1], second[6]]).toEqual(["Thanks", "general"]);
  expect(second[7], "under the first one's id it would be taken for a retry, and dropped").not.toBe(first[7]);
});

it.each([true, false])("leaves someone who went elsewhere while it was sending where they are (sent: %s)", async (ok) => {
  let answer = (_: boolean) => {};
  m.sendMessage.mockImplementationOnce(() => new Promise((done) => { answer = done; }));
  pick("eng");
  write("Ship it");
  await send();
  expect($<HTMLTextAreaElement>("textarea").readOnly).toBe(true);
  closeThreadList();
  draw();
  answer(ok);
  await settle();
  expect(m.showChannel).not.toHaveBeenCalled();
  expect(m.toast).toHaveBeenCalledTimes(ok ? 0 : 1);
  await openNewChat(p);
  expect($<HTMLTextAreaElement>("textarea").value).toBe(ok ? "" : "Ship it");
});

it("keeps who and what was written when left without sending, less anyone who has gone", async () => {
  pick("ana");
  pick("bo");
  write("Half a thought");
  closeThreadList();
  draw();
  m.people = [{ id: "b", name: "Bo Ruiz" }];
  await openNewChat(p);
  expect($<HTMLTextAreaElement>("textarea").value).toBe("Half a thought");
  expect(tags()).toEqual(["BRBo Ruiz"]);
});

it("offers the people once the direct messages are read", async () => {
  m.dmLists.delete("p");
  type("ana");
  expect(offered()).toEqual([]);
  m.refreshDms.mockImplementationOnce(async () => void m.dmLists.set("p", { conversations: [] }));
  await openNewChat(p);
  expect(offered()).toEqual(["ABAna Bell"]);
});

it("sends on the key the person picked, and adds a line on the other", async () => {
  pick("gen");
  write("half a message");
  expect($(".send-key-hint")).not.toBeNull();
  press($("textarea"), "Enter", { keyCode: 229 });
  expect(m.sendMessage).not.toHaveBeenCalled();
  setCmdReturnSends(true);
  try {
    expect(press($("textarea"), "Enter")).toBe(false);
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(press($("textarea"), "Enter", { metaKey: true })).toBe(true);
    await settle();
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
  } finally {
    setCmdReturnSends(false);
  }
});
