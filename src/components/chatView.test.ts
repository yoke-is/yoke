// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

describe("the thread's prompt rail", () => {
  it("is the same rail from one render to the next, so a scrub on it survives", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: "first", to: "p", label: "Concierge" }]);
    const rail = chatView(p as never).querySelector(".rail");
    chat.threads.set("p", [...chat.threads.get("p")!, { type: "sent", id: "m2", at: 2, text: "second", to: "p", label: "Concierge" }]);
    expect(chatView(p as never).querySelector(".rail")).toBe(rail);
    expect(chatView({ ...p, id: "q" } as never).querySelector(".rail")).not.toBe(rail);
  });
});

describe("cancelling a message still being worked on", () => {
  const sent = { type: "sent", id: "m1", at: Date.now(), text: "Rewrite the relay", to: "p", label: "Concierge" } as const;

  it("puts a red trash button behind the working dots that cancels it", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    app.state.role = "host";
    chat.threads.set("p", [sent]);
    const cancelled = [sent, { type: "cancelled", id: "m1", at: Date.now() }];
    app.call.mockImplementation((async (cmd: string) => (cmd === "chat_cancel" ? cancelled : null)) as never);
    const view = chatView(p as never);
    const trash = view.querySelector<HTMLButtonElement>(".working .dots-cancel .cancel")!;
    expect(trash.getAttribute("aria-label")).toBe("Cancel this message");
    trash.click();
    // A second click while the first is in flight sends nothing more.
    trash.click();
    expect(chatView(p as never).querySelector<HTMLButtonElement>(".working .cancel")!.disabled).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect((app.call.mock.calls as unknown[][]).filter((c) => c[0] === "chat_cancel")).toHaveLength(1);
    expect(app.call).toHaveBeenCalledWith("chat_cancel", { id: "p", message: "m1" });
    const after = chatView(p as never);
    expect(after.querySelector(".working .dots")).toBeNull();
    expect(after.querySelector(".working.note.cancelled")?.textContent).toBe("Cancelled");
  });

  it("offers no trash on a message to a cook, which a kitchen notice can't reach", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    chat.threads.set("p", [{ ...sent, cook: "eng1" }]);
    const view = chatView(p as never);
    expect(view.querySelector(".working .dots")).not.toBeNull();
    expect(view.querySelector(".working .cancel")).toBeNull();
  });

  it("offers no trash on someone else's message", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    chat.threads.set("p", [{ ...sent, author: { id: "g1", name: "Sam", role: "guest" } }]);
    const view = chatView(p as never);
    expect(view.querySelector(".working .dots")).not.toBeNull();
    expect(view.querySelector(".working .cancel")).toBeNull();
  });
});

describe("the user's own message bubble", () => {
  it("renders Markdown, keeping @-mentions and links", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    const text = "Please **ship it** with `npm test`, ask @yoke\n\n- one\n- two\n\nSee https://yoke.is";
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text, to: "p", label: "Concierge" }]);
    const bubble = chatView(p as never).querySelector(".msg.me .bubble")!;
    expect(bubble.querySelector("strong")?.textContent).toBe("ship it");
    expect(bubble.querySelector("code")?.textContent).toBe("npm test");
    expect([...bubble.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["one", "two"]);
    expect(bubble.querySelector(".mention")?.textContent).toBe("@yoke");
    expect(bubble.querySelector("a")?.getAttribute("data-href")).toBe("https://yoke.is");
    expect(bubble.textContent).not.toContain("**");
    // Underscores in a name are not emphasis.
    chat.bots = { ...chat.bots, aliases: { my_agent_name: "c1" } };
    chat.threads.set("p", [{ type: "sent", id: "m2", at: 1, text: "ask @my_agent_name about snake_case_id", to: "p", label: "Concierge" }]);
    const named = chatView(p as never).querySelector(".msg.me .bubble")!;
    expect([named.querySelector(".mention")?.textContent, named.querySelector("em")]).toEqual(["@my_agent_name", null]);
    // The copy button still copies the text as typed.
    expect(bubble.querySelector(":scope > .copy")).not.toBeNull();
  });
});

describe("jumping to a message from a card", () => {
  it("gives up on a message that isn't drawn in time, so a later render doesn't scroll", async () => {
    const { chat } = await import("../chat");
    const { chatView, jumpToMessage } = await import("./chatView");
    app.state.projects = [p];
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: "hi", to: "p", label: "AD" }]);
    const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      jumpToMessage("p", "m9");
      chatView(p as never);
      await Promise.resolve();
      // The message turns up only after the wait is over.
      vi.advanceTimersByTime(5000);
      chat.threads.set("p", [...chat.threads.get("p")!, { type: "sent", id: "m9", at: 2, text: "late", to: "p", label: "AD" }]);
      chatView(p as never);
      await Promise.resolve();
      expect(into).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      into.mockRestore();
    }
  });

  it("switches to the chat, scrolls the message into view and marks it for a moment", async () => {
    const { chat } = await import("../chat");
    const { chatView, jumpToMessage } = await import("./chatView");
    app.state.projects = [p];
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "file yoke-7k2", to: "p", label: "AD" },
      { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "Filed yoke-7k2." },
      { type: "sent", id: "m2", at: 3, text: "later", to: "p", label: "AD" },
    ]);
    const scrolled: string[] = [];
    const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(this.dataset.msg ?? "");
    });
    vi.useFakeTimers();
    try {
      app.setView.mockClear();
      jumpToMessage("p", "m1#0");
      expect(app.setView).toHaveBeenCalledWith("chat");
      const view = chatView(p as never);
      await Promise.resolve();
      expect(scrolled).toEqual(["m1#0"]);
      expect(view.querySelector('[data-msg="m1#0"]')!.classList.contains("jumped")).toBe(true);
      expect(view.querySelector('[data-msg="m1"]')!.classList.contains("jumped")).toBe(false);
      // A render soon after (a poll, a clock) draws the thread anew and keeps the mark.
      const again = chatView(p as never);
      await Promise.resolve();
      expect(again.querySelector('[data-msg="m1#0"]')!.classList.contains("jumped")).toBe(true);
      vi.advanceTimersByTime(2500);
      expect(again.querySelector('[data-msg="m1#0"]')!.classList.contains("jumped")).toBe(false);
      // Once only: a later render leaves the scroll alone, and the mark is gone.
      const later = chatView(p as never);
      await Promise.resolve();
      expect(scrolled).toEqual(["m1#0"]);
      expect(later.querySelector(".jumped")).toBeNull();
    } finally {
      vi.useRealTimers();
      into.mockRestore();
    }
  });
});
