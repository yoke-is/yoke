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
  const deps = { send, fetch: vi.fn(async (_p: string, _m: string) => "f1"), drop: vi.fn(), withdraw: vi.fn(async () => true), read: vi.fn(async (): Promise<CommandState | null> => null), back: vi.fn() };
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

  it("dates a message from another day, and one from today once the day is over", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 24, 17, 0) });
    onTestFinished(() => void vi.useRealTimers());
    const { chat } = mount();
    const events = [23, 24].map((day) => ({ type: "posted", id: `o${day}`, at: new Date(2026, 11, day, 9, 5).getTime(), file: `${day}.md`, text: "News" }));
    const times = () => [...chat.el.querySelectorAll("time")].map((t) => /23|24/.exec(t.textContent!)?.[0] ?? "time only");
    chat.update(base({ events }));
    expect(times()).toEqual(["23", "time only"]);
    vi.setSystemTime(new Date(2026, 11, 25, 8, 0));
    chat.update(base({ events }));
    expect(times()).toEqual(["23", "24"]);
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

  /** The chat with only its latest message, m9, and what the Mac answers when asked for `id`. */
  const seek = async (id: string, ack: { status: string; error?: string; events?: unknown[] }) => {
    const m = mount();
    const latest = [{ ...events[0], id: "m9", at: 9, text: "Say m9" }];
    m.chat.update(base({ events: latest }));
    m.chat.reveal(id);
    await flush();
    // The event says what came, and a read hands the messages over, once.
    m.deps.read.mockReset().mockResolvedValue(null).mockResolvedValueOnce({ state: "acked", ack });
    m.chat.command("f1", { state: "acked", ack: { ...ack, events: undefined } });
    await flush();
    return { ...m, latest };
  };
  const rows = (el: HTMLElement) => [...el.querySelectorAll(".chat-lines > li")].map((l) => l.querySelector(".bubble")?.textContent ?? l.textContent);

  it("older than the phone holds is asked of the Mac once, and shown marked with what surrounds it", async () => {
    const { chat, deps, latest } = await seek("m2", { status: "found", events });
    expect(deps.fetch.mock.calls).toEqual([["p1", "m2"]]);
    expect(linked(chat.el)).toEqual(["Say m2"]);
    expect(note(chat.el).hidden).toBe(true);
    const gap = "There may be messages here that aren't on this phone.";
    expect(rows(chat.el)).toEqual(["Say m1", "Say m2", "Say m3", gap, "Say m9"]);
    // They stay while the Mac's news comes in, and go with the chat.
    chat.update(base({ events: [...latest, { ...events[0], id: "m10", at: 10, text: "Say m10" }] }));
    expect(rows(chat.el)).toEqual(["Say m1", "Say m2", "Say m3", gap, "Say m9", "Say m10"]);
    chat.left();
    chat.update(base({ events: latest }));
    expect(rows(chat.el)).toEqual(["Say m9"]);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });

  it("goes from the page and the app core once the person leaves its chat", async () => {
    const { chat } = await seek("m2", { status: "found", events });
    expect(rows(chat.el)).toContain("Say m1");
    chat.left();
    expect(rows(chat.el)).toEqual(["Say m9"]);

    // Left before the answer, and before the core even said what the ask is called.
    for (const early of [false, true]) {
      const { chat, deps } = mount();
      chat.reveal("m2");
      if (!early) await flush();
      chat.left();
      await flush();
      expect(deps.drop.mock.calls).toEqual([["f1"]]);
    }
  });

  it("shows no gap when what the Mac sent reaches the latest messages", async () => {
    const { chat, latest } = await seek("m2", { status: "found", events: [...events, { ...events[0], id: "m9", at: 9, text: "Say m9" }] });
    expect(rows(chat.el)).toEqual(["Say m1", "Say m2", "Say m3", "Say m9"]);
    expect(latest).toHaveLength(1);
  });

  it("the Mac doesn't send is said not to be here, and one an older Yoke can't look up is left to the Mac", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    for (const [status, says] of [
      ["not_here", "imac can't show that message here. It may have been deleted, or be one that stays on the Mac."],
      ["refused", "That message isn't on this phone. It has only the latest ones, so open the link on your Mac to see it."],
    ]) {
      const { chat, deps, latest } = await seek("m2", { status, error: "no" });
      expect(note(chat.el).textContent).toBe(says);
      // The answer stands: no second ask, and the wait's own words don't replace it.
      chat.update(base({ events: latest, link: { kind: "offline", mac: "imac" } }));
      chat.update(base({ events: latest }));
      vi.advanceTimersByTime(60_000);
      expect(note(chat.el).textContent).toBe(says);
      expect(note(chat.el).hidden).toBe(false);
      expect(linked(chat.el)).toEqual([]);
      expect(deps.fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("is not asked for while the Mac isn't there, and an answer after the person moved on changes nothing", async () => {
    const { chat, deps, tap, type } = mount();
    chat.update(base({ link: { kind: "away", mac: "imac" } }));
    chat.reveal("m2");
    expect(deps.fetch).not.toHaveBeenCalled();
    chat.update(base());
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    await flush();
    type("hi");
    tap("Send");
    chat.command("f1", { state: "acked", ack: { status: "found", events } });
    expect(linked(chat.el)).toEqual([]);
    expect(rows(chat.el)).toEqual(["hi"]);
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
