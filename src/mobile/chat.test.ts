// @vitest-environment happy-dom
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createChat, type ChatState } from "./chat";
import type { CommandState } from "./stopLogic";
import { phoneMarkdown } from "./phoneMarkdown";

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};
const base = (over: Partial<ChatState> = {}): ChatState => ({
  project: { id: "p1", name: "yoke" },
  events: [],
  link: { kind: "connected", mac: "imac" },
  stop: { button: [], bar: null },
  ...over,
});

function mount(send = vi.fn(async (_p: string, _t: string) => "c1")) {
  const deps = { send, withdraw: vi.fn(async () => true), read: vi.fn(async (): Promise<CommandState | null> => null), back: vi.fn() };
  deps.read.mockResolvedValueOnce({ state: "queued" }).mockResolvedValueOnce(null);
  const chat = createChat(deps);
  document.body.replaceChildren(chat.el);
  chat.update(base());
  const box = chat.el.querySelector("textarea")!;
  const tap = (label: string) => [...chat.el.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  const type = (text: string) => {
    box.value = text;
    box.dispatchEvent(new Event("input"));
  };
  return { chat, deps, box, tap, type, lines: () => [...chat.el.querySelectorAll(".line")].map((l) => l.textContent) };
}
afterEach(() => document.body.replaceChildren());

describe("the phone's chat", () => {
  it("sends what was typed, says where it is, and gives way to the Mac's copy", async () => {
    const { chat, deps, box, tap, type, lines } = mount();
    type("  Ship it ");
    tap("Send");
    expect(deps.send).toHaveBeenCalledWith("p1", "Ship it");
    expect(box.value).toBe("");
    await flush();
    expect(lines()).toEqual(["Ship itWaiting to reach imacDon't send"]);
    chat.command("c1", { state: "sent" });
    expect(lines()[0]).toContain("imac hasn't picked it up yet");
    chat.command("c1", { state: "acked", ack: { status: "done" } });
    chat.update(base({ events: [{ type: "sent", id: "m1", at: 1, text: "Ship it", to: "p1", label: "yoke" }] }));
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("You");
  });

  it("keeps a message that failed, and sends it again on a tap", async () => {
    const { deps, tap, type, lines } = mount(vi.fn().mockRejectedValueOnce("This phone isn't paired with a Mac.").mockResolvedValue("c2"));
    type("hi");
    tap("Send");
    await flush();
    expect(lines()[0]).toContain("Not sent. This phone isn't paired with a Mac.");
    tap("Try again");
    await flush();
    expect(deps.send).toHaveBeenCalledTimes(2);
    expect(lines()).toEqual(["hiWaiting to reach imacDon't send"]);
    tap("Don't send");
    await flush();
    expect(lines()).toEqual([]);
  });

  it("keeps the text box, its words and its focus when messages come in, and a draft for each project", () => {
    const { chat, box, type } = mount();
    box.focus();
    type("half a thou");
    chat.update(base({ events: [{ type: "posted", id: "o1", at: 1, file: "a.md", text: "News" }] }));
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe("half a thou");
    chat.update(base({ project: { id: "p2", name: "site" } }));
    expect(box.value).toBe("");
    chat.update(base());
    expect(box.value).toBe("half a thou");
  });

  it("a message the app core dropped can be removed, and unpairing forgets them all", async () => {
    const { chat, deps, tap, type, lines } = mount();
    type("hi");
    tap("Send");
    await flush();
    deps.withdraw.mockResolvedValueOnce(false);
    tap("Don't send");
    await flush();
    expect(lines()[0]).toContain("lost track of it");
    tap("Remove");
    expect(lines()).toEqual([]);
    deps.read.mockResolvedValue({ state: "queued" });
    type("hi");
    tap("Send");
    await flush();
    chat.forget();
    expect(lines()).toEqual([]);
  });

  it("can't send nothing", () => {
    const { deps, tap, type } = mount();
    type("   ");
    tap("Send");
    expect(deps.send).not.toHaveBeenCalled();
  });
});

describe("a tapped message link's message", () => {
  const events = ["m1", "m2", "m3"].map((id, i) => ({ type: "sent", id, at: i + 1, text: `Say ${id}`, to: "p1", label: "yoke" }));
  const linked = (el: HTMLElement) => [...el.querySelectorAll(".linked .bubble")].map((b) => b.textContent);
  const note = (el: HTMLElement) => el.querySelector<HTMLElement>(".chat-note")!;

  it("is marked when the chat has it, one at a time", () => {
    const { chat } = mount();
    chat.update(base({ events }));
    chat.reveal("m2");
    expect(linked(chat.el)).toEqual(["Say m2"]);
    expect(note(chat.el).hidden).toBe(true);
    chat.reveal("m1");
    expect(linked(chat.el)).toEqual(["Say m1"]);
  });

  it("is looked for, then said not to be here, and shows when the Mac sends it", () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { chat } = mount();
    chat.update(base({ events: events.slice(0, 1) }));
    chat.reveal("m3");
    expect(note(chat.el).hidden).toBe(false);
    expect(note(chat.el).textContent).toBe("Looking for that message…");
    // A Mac that isn't there yet can still have it.
    chat.update(base({ events: events.slice(0, 1), link: { kind: "offline", mac: "imac" } }));
    vi.advanceTimersByTime(60_000);
    expect(note(chat.el).textContent).toBe("Looking for that message…");
    chat.update(base({ events: events.slice(0, 1) }));
    vi.advanceTimersByTime(5000);
    expect(note(chat.el).textContent).toContain("open the link on your Mac");
    chat.update(base({ events }));
    expect(note(chat.el).hidden).toBe(true);
    expect(linked(chat.el)).toEqual(["Say m3"]);
  });

  it("gives way to its answer when that comes after it", () => {
    const { chat } = mount();
    chat.update(base({ events }));
    chat.reveal("m2");
    expect(linked(chat.el)).toEqual(["Say m2"]);
    const answer = { type: "reply", id: "m2", at: 9, file: "m2.1.md", seq: 1, is_final: true, text: "Done." };
    chat.update(base({ events: [...events, answer] }));
    expect(linked(chat.el)).toEqual(["Done."]);
    // Found: a later one is news, not the message they tapped.
    chat.update(base({ events: [...events, answer, { ...answer, at: 10, file: "m2.2.md", seq: 2, text: "And tidied." }] }));
    expect(linked(chat.el)).toEqual(["Done."]);
  });

  it("no longer moves the chat once the person writes, goes back, or opens another project", () => {
    for (const leave of ["write", "back", "switch"]) {
      const { chat, tap, type } = mount();
      chat.reveal("m3");
      if (leave === "write") {
        type("hi");
        tap("Send");
      } else if (leave === "back") chat.left();
      else chat.update(base({ project: { id: "p2", name: "other" } }));
      expect(note(chat.el).hidden).toBe(true);
      chat.update(base({ events }));
      expect(linked(chat.el)).toEqual([]);
    }
  });
});

describe("a message's Markdown on the phone", () => {
  it("shows markup as text and a link's address, with nothing to tap", () => {
    const el = phoneMarkdown("**Done** <img src=x>\n\n- [the PR](https://example.com/1)\n- https://yoke.is");
    expect(el.querySelector("strong")!.textContent).toBe("Done");
    expect(el.querySelector("img, a")).toBeNull();
    expect([...el.querySelectorAll("li")].map((l) => l.textContent)).toEqual(["the PR (https://example.com/1)", "https://yoke.is"]);
  });
});
