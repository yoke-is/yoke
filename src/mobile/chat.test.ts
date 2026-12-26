// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("says 10 minutes after a message that may not have arrived that no answer came, with nothing new from the Mac", () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const { chat, lines } = mount();
      const events = [
        { type: "sent", id: "m1", at: 1_000_000, text: "Ship it", to: "p1", label: "yoke" },
        { type: "posted", id: "n1", at: 1_000_001, file: "send-unconfirmed-m1.md", text: "x" },
      ];
      chat.update(base({ events }));
      vi.advanceTimersByTime(599_999);
      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toMatch(/Ship itYoke couldn't confirm that Concierge got this message/);
      vi.advanceTimersByTime(1);
      expect(lines()[0]).toMatch(/Ship itNo answer from Concierge after 10 minutes\./);
    } finally {
      vi.useRealTimers();
    }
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

describe("a message's Markdown on the phone", () => {
  it("shows markup as text and a link's address, with nothing to tap", () => {
    const el = phoneMarkdown("**Done** <img src=x>\n\n- [the PR](https://example.com/1)\n- https://yoke.is");
    expect(el.querySelector("strong")!.textContent).toBe("Done");
    expect(el.querySelector("img, a")).toBeNull();
    expect([...el.querySelectorAll("li")].map((l) => l.textContent)).toEqual(["the PR (https://example.com/1)", "https://yoke.is"]);
  });
});
