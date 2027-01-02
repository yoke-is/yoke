// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeReply, encodeReply } from "../replyLogic";
import { turns, type ChatEvent } from "../thread";

const p = { id: "p", name: "Yoke", folder: "", kitchen: { host: "", name: "yoke" }, chief: "AD" } as never;
const render = vi.fn();
const status = new Map<string, unknown>();
vi.mock("../app", () => ({ render, state: { status } }));
const focusBox = vi.fn();
vi.mock("./composer", () => ({ focusBox }));
const sendMessage = vi.fn(async (..._: unknown[]) => true);
const chat = { threads: new Map<string, ChatEvent[]>(), sendError: new Map<string, string>() };
vi.mock("../chat", () => ({ chat, sendMessage, threadTurns: () => turns(chat.threads.get("p")!), projectCooks: () => [{ name: "ops" }, { name: "rev" }] }));
const sam = { id: "sam", name: "Sam", role: "guest" as const };
type Pending = { text: string; context?: string; ack: { status: string } | null };
const room = { admitted: true, removed: false, access: "collaborator", outbox: [] as Pending[] };
let guest = true;
vi.mock("../role", () => ({ isGuestIn: () => guest, joinedIn: () => room, viewerIn: () => sam }));
let only: { name: string; agents: string[] } | null = null;
vi.mock("./channelsPanel", () => ({ channelsOf: () => ({ placed: only ? { S: "plans" } : {} }), limitedChannel: (_: string, c: string) => (c === "plans" ? only : null) }));

const sent = (id: string, author: object, text: string, context?: string) => ({ type: "sent", id, at: Date.now() - 2, text, to: "p", label: "AD", author, context }) as ChatEvent;
const post = (at = Date.now() - 1, file = "shipped-M-demo-1.md") => ({ type: "posted", id: "S", at, file, answers: "M", text: "@Sam, what you asked for is out in v2: “Export”." }) as ChatEvent;
const quote = encodeReply({ id: "S", source: "posted|S", from: "Concierge", text: "out" });

let row: HTMLElement | null;
async function draw() {
  const { shippedReply } = await import("./shippedReply");
  row = shippedReply(p, turns(chat.threads.get("p")!).find((t) => t.posted)!);
  document.body.replaceChildren(...(row ? [row] : []));
  return row;
}
const labels = () => [...row!.querySelectorAll("button")].map((b) => b.textContent);
const press = async (label: string) => {
  [...row!.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return draw();
};
const shown = () => row!.querySelector(".shipped-reply-words")!.textContent;
const thread = (...events: ChatEvent[]) => chat.threads.set("p", events);

describe("the question under a post that someone's ask is out", () => {
  beforeEach(() => {
    vi.resetModules();
    sendMessage.mockReset().mockResolvedValue(true);
    chat.sendError.clear();
    status.clear();
    focusBox.mockClear();
    Object.assign(room, { admitted: true, removed: false, access: "collaborator", outbox: [] });
    guest = true;
    only = null;
    thread(sent("M", sam, "Export?"), post());
  });

  it("shows Works' reply, and sends exactly that as a reply to the post", async () => {
    await draw();
    expect(labels()).toEqual(["Works", "Not yet"]);
    await press("Works");
    expect(sendMessage).not.toHaveBeenCalled();
    const words = "It works: demo-1. Please add a note to the task saying so. Nothing else is needed.";
    expect(shown()).toBe(words);
    await press("Send");
    expect(sendMessage).toHaveBeenCalledOnce();
    const [, text, context, help, to, , channel] = sendMessage.mock.calls[0]!;
    expect([text, help, to, channel]).toEqual([words, false, "", "general"]);
    expect(decodeReply(context as string)).toMatchObject({ id: "S", source: "posted|S" });
    expect(decodeReply(context as string)!.unchosen).toBeUndefined();
  });

  it("asks for the task to be reopened only if it is closed, with the note as typed", async () => {
    await draw();
    await press("Not yet");
    await press("Send");
    expect(sendMessage).not.toHaveBeenCalled();
    const note = row!.querySelector("textarea")!;
    note.value = " It's empty ";
    note.dispatchEvent(new Event("input"));
    const words = "Not yet: It's empty\n\nThis is about demo-1. Please reopen it if it is closed, and add this note to it.";
    expect(shown()).toBe(words);
    sendMessage.mockResolvedValue(false);
    await press("Send");
    expect(sendMessage.mock.calls[0]![1]).toBe(words);
    expect(row!.querySelector("textarea")!.value, "kept when it didn't go").toBe(" It's empty ");
    expect(chat.sendError.get("p")).toContain("Try again");
  });

  it("keeps the note for the next Not yet after Escape or Cancel, and leaves an input method's keys to it", async () => {
    await draw();
    await press("Not yet");
    const note = () => row!.querySelector("textarea")!;
    note().value = "まだ空です";
    const above = vi.fn();
    document.body.onkeydown = above;
    const key = (init: object) => note().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init }));
    for (const init of [{ isComposing: true }, { isComposing: true, key: "Enter", metaKey: true }, { keyCode: 229 }]) expect(key(init), "left to the input method").toBe(true);
    expect(above, "the key that ends a word stays here, or the thread would close").toHaveBeenCalledTimes(2);
    expect(sendMessage).not.toHaveBeenCalled();
    await draw();
    expect(key({})).toBe(false);
    await draw();
    expect(labels()).toEqual(["Works", "Not yet"]);
    for (const then of ["Cancel", "Send"]) {
      await press("Not yet");
      expect(shown()).toContain("Not yet: まだ空です\n");
      await press(then);
    }
    await press("Not yet");
    expect(note().value, "sent, so the next one starts empty").toBe("");
  });

  it("gives the keyboard to the message box once sent, unless the person took it elsewhere", async () => {
    const other = document.createElement("input");
    for (const [goes, moves, times] of [[false, false, 0], [true, true, 0], [true, false, 1]] as const) {
      await draw();
      if (labels()[0] === "Works") await press("Works");
      document.body.append(other);
      sendMessage.mockImplementationOnce(async () => (moves && other.focus(), goes));
      await press("Send");
      expect(focusBox).toHaveBeenCalledTimes(times);
    }
  });

  it("names every task of the post, and an agent of a channel that holds only some", async () => {
    thread(sent("M", sam, "Export?"), post(Date.now(), "shipped-M-demo-1+demo-2.3.md"));
    only = { name: "Plans", agents: ["rev"] };
    await draw();
    await press("Works");
    expect(shown()).toBe("@rev It works: demo-1 and demo-2.3. Please add a note to the tasks saying so. Nothing else is needed.");
    await press("Send");
    expect(sendMessage.mock.calls[0]![6]).toBe("plans");
  });

  it("sends once while a send is on its way", async () => {
    let go = (_: boolean) => {};
    sendMessage.mockReturnValue(new Promise<boolean>((r) => (go = r)));
    await draw();
    await press("Works");
    await press("Send");
    await press("Send");
    expect(sendMessage).toHaveBeenCalledOnce();
    go(true);
  });

  it("asks an Owner, Team lead or Collaborator who was let in, and no one else", async () => {
    for (const access of ["owner", "lead", "collaborator"]) {
      room.access = access;
      expect(await draw(), access).not.toBeNull();
    }
    room.access = "viewer";
    expect(await draw()).toBeNull();
    Object.assign(room, { access: "owner", admitted: false });
    expect(await draw()).toBeNull();
    Object.assign(room, { admitted: true, removed: true });
    expect(await draw()).toBeNull();
    room.removed = false;
    guest = false;
    expect(await draw(), "the host").toBeNull();
  });

  it("asks only under Yoke's post about the person's own message, for 7 days", async () => {
    thread(sent("M", { ...sam, id: "kim" }, "Export?"), post());
    expect(await draw()).toBeNull();
    thread(sent("M", sam, "Export?"), post(Date.now(), "export.md"));
    expect(await draw()).toBeNull();
    const day = 24 * 60 * 60_000;
    thread(sent("M", sam, "Export?"), post(Date.now() - 6.9 * day));
    expect(await draw()).not.toBeNull();
    thread(sent("M", sam, "Export?"), post(Date.now() - 7.1 * day));
    expect(await draw()).toBeNull();
  });

  it("asks once, again only when the answer was cancelled, refused, not sent or given to no agent", async () => {
    const said = sent("A", sam, "@rev It works: demo-1.", quote);
    thread(sent("M", sam, "Export?"), post(), said);
    expect(await draw()).toBeNull();
    thread(sent("M", sam, "Export?"), post(), said, { type: "cancelled", id: "A", at: Date.now() });
    expect(await draw()).not.toBeNull();
    thread(sent("M", sam, "Export?"), post(), said, { type: "delivery", id: "A", at: Date.now(), attempt: 1, state: "refused" });
    expect(await draw(), "no agent got it").not.toBeNull();
    thread(sent("M", sam, "Export?"), post(), { ...said, label: "", unwatched: true } as ChatEvent);
    expect(await draw(), "it went to people alone").not.toBeNull();
    status.set("p", { agents: [], without_agents: true });
    expect(await draw(), "no agent to ask").toBeNull();
    status.clear();
    thread(sent("M", sam, "Export?"), post(), sent("A", sam, "Thanks, where is it?", quote), sent("B", { ...sam, id: "kim" }, "It works: demo-1.", quote));
    expect(await draw(), "another reply, and another person's").not.toBeNull();
    for (const [status, asks] of [[null, false], ["held", false], ["refused", true], ["failed", true]] as const) {
      room.outbox = [{ text: "Not yet: x", context: quote, ack: status && { status } }];
      expect(!!(await draw()), `${status}`).toBe(asks);
    }
  });
});
