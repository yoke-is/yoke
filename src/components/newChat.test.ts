// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  sendMessage: vi.fn(async (..._a: unknown[]) => true),
  sendDmTo: vi.fn(async (_p: string, _to: string, _text: string): Promise<string | null> => null),
  openDm: vi.fn(),
  refreshDms: vi.fn(async () => {}),
  showChannel: vi.fn(),
  sendError: new Map<string, string>(),
  dmLists: new Map<string, unknown>([["p", {}]]),
}));
vi.mock("../chat", () => ({ chat: { sendError: m.sendError }, sendMessage: m.sendMessage }));
vi.mock("../dm", () => ({ dmLists: m.dmLists, openDm: m.openDm, refreshDms: m.refreshDms, sendDmTo: m.sendDmTo }));
vi.mock("../sketchDm", () => ({ dmPeople: () => [{ id: "b", name: "Bo" }, { id: "a", name: "Ana" }] }));
vi.mock("./attachments", () => ({ viewing: () => false }));
vi.mock("./channelsPanel", () => ({
  hasChannels: () => true,
  showChannel: m.showChannel,
  channelsOf: () => ({ channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "Engineering", at: 1, people: ["a"] }], placed: {} }),
}));
const { onUsed } = await import("../called");
const { openNewChat, recipients } = await import("./newChat");
const { setCmdReturnSends } = await import("../sendKey");

const p = { id: "p" } as never;
const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(`.new-chat-dialog ${s}`)!;
const rows = () => [...document.querySelectorAll<HTMLElement>(".new-chat-pick")];
const tick = (name: string) => rows().find((r) => r.textContent === name)!.querySelector("input")!.click();
const ticked = () => rows().filter((r) => r.querySelector("input")!.checked).map((r) => r.textContent);
const write = (words: string) => {
  const t = $<HTMLTextAreaElement>("textarea");
  t.value = words;
  t.dispatchEvent(new Event("input"));
};
const send = async () => {
  $("form").dispatchEvent(new Event("submit", { cancelable: true }));
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const shown = () => document.querySelector(".new-chat-dialog") !== null;

beforeEach(async () => {
  if (shown()) {
    write("");
    $<HTMLButtonElement>("button").click();
  }
  vi.clearAllMocks();
  m.sendError.clear();
  await openNewChat(p);
});

it("lists channels, groups and people, and finds one by name", () => {
  expect(recipients(p).map((r) => `${r.kind} ${r.name}`)).toEqual(["channel General", "group Engineering", "person Ana", "person Bo"]);
  const find = $<HTMLInputElement>(".new-chat-find");
  find.value = "#gen";
  find.dispatchEvent(new Event("input"));
  expect(rows().filter((r) => !r.hidden).map((r) => r.textContent)).toEqual(["#General"]);
});

it("reads the direct messages first when they weren't yet, and lists no one where there are none", async () => {
  $<HTMLButtonElement>("button").click();
  m.dmLists.delete("p");
  await openNewChat(p);
  expect(rows().map((r) => r.textContent)).toEqual(["#General", "Engineering"]);
  $<HTMLButtonElement>("button").click();
  m.refreshDms.mockImplementationOnce(async () => void m.dmLists.set("p", {}));
  await openNewChat(p);
  expect(rows().map((r) => r.textContent)).toContain("Ana");
});

it("goes to one channel or group, or to several people", () => {
  tick("#General");
  tick("Engineering");
  expect(ticked()).toEqual(["Engineering"]);
  tick("Ana");
  tick("Bo");
  expect(ticked()).toEqual(["Ana", "Bo"]);
  expect($(".new-chat-goes").textContent).toContain("Each person gets their own direct message.");
  tick("#General");
  expect(ticked()).toEqual(["#General"]);
});

it("counts a message that went, and none that didn't", async () => {
  const count = vi.fn();
  onUsed(count);
  tick("#General");
  write("Ship it");
  m.sendMessage.mockResolvedValueOnce(false);
  await send();
  expect(count).not.toHaveBeenCalled();
  await send();
  expect(count.mock.calls).toEqual([["message_sent"]]);
  onUsed(null);
});

it("sends to a group in its own channel and opens it", async () => {
  tick("Engineering");
  await send();
  expect(m.sendMessage).not.toHaveBeenCalled();
  write("Ship it");
  await send();
  expect(m.sendMessage.mock.calls[0].slice(1, 7)).toEqual(["Ship it", undefined, false, "Ship it", [], "c1"]);
  expect(m.sendMessage.mock.calls[0][9], "answers no agent's question").toBe(true);
  expect(m.showChannel).toHaveBeenCalledWith("p", "c1");
  expect(shown()).toBe(false);
});

it("doesn't send on the Return that takes an input method's word", async () => {
  tick("#General");
  write("会議");
  const press = async (keyCode: number) => {
    $("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode, bubbles: true, cancelable: true }));
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };
  await press(229);
  expect(m.sendMessage).not.toHaveBeenCalled();
  await press(13);
  expect(m.sendMessage).toHaveBeenCalledOnce();
});

it("says why a channel message didn't go, keeps the words, and tries again under the same id", async () => {
  m.sendMessage.mockImplementationOnce(async () => {
    m.sendError.set("p", "That channel is gone.");
    return false;
  });
  tick("Engineering");
  write("Ship it");
  await send();
  expect($(".channel-error").textContent).toBe("That channel is gone.");
  expect(m.sendError.has("p")).toBe(false);
  expect($<HTMLTextAreaElement>("textarea").value).toBe("Ship it");
  await send();
  expect(m.sendMessage.mock.calls[1][7]).toBe(m.sendMessage.mock.calls[0][7]);
});

it("sends each person their own message, and a second press only to those it didn't reach", async () => {
  m.sendDmTo.mockImplementation(async (_p, to) => (to === "b" && m.sendDmTo.mock.calls.length < 3 ? "Offline." : null));
  tick("Ana");
  tick("Bo");
  write("Lunch?");
  await send();
  expect($(".channel-error").textContent).toBe("Sent to Ana. Not sent to Bo: Offline.");
  expect(ticked()).toEqual(["Bo"]);
  await send();
  expect(m.sendDmTo.mock.calls.map((c) => c[1])).toEqual(["a", "b", "b"]);
  expect(shown()).toBe(false);
});

it("stays open while a message is on its way, so a failure is seen", async () => {
  let answer = (_: boolean) => {};
  m.sendMessage.mockImplementationOnce(() => new Promise((done) => { answer = done; }));
  tick("Engineering");
  write("Ship it");
  await send();
  $<HTMLButtonElement>("button").click();
  document.querySelector(".new-chat-dialog")!.dispatchEvent(new Event("cancel", { cancelable: true }));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(shown()).toBe(true);
  m.sendError.set("p", "That channel is gone.");
  answer(false);
  await new Promise((r) => setTimeout(r, 0));
  expect($(".channel-error").textContent).toBe("That channel is gone.");
  $<HTMLButtonElement>("button").click();
  expect(shown()).toBe(false);
});

it("keeps what was written when closed without sending", async () => {
  write("Half a thought");
  $<HTMLButtonElement>("button").click();
  expect(shown()).toBe(false);
  await openNewChat(p);
  expect($<HTMLTextAreaElement>("textarea").value).toBe("Half a thought");
});

it("sends on the key the person picked, and adds a line on the other", async () => {
  const press = (init: KeyboardEventInit) => {
    const e = new KeyboardEvent("keydown", { key: "Enter", cancelable: true, ...init });
    $("textarea").dispatchEvent(e);
    return e.defaultPrevented;
  };
  tick("#General");
  write("half a message");
  expect(document.querySelector(".new-chat-dialog .send-key-hint")).not.toBeNull();
  setCmdReturnSends(true);
  try {
    expect(press({})).toBe(false);
    expect(m.sendMessage).not.toHaveBeenCalled();
    expect(press({ metaKey: true })).toBe(true);
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(shown()).toBe(false);
  } finally {
    setCmdReturnSends(false);
  }
});
