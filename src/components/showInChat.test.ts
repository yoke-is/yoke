// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), initBeads: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map(), view: "board", mode: { kind: "view" } } };
vi.mock("../app", () => app);
vi.mock("../board", () => ({ openBead: vi.fn() }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

describe("showing a message from a card", () => {
  it("switches to the chat and brings that message into view, its thread open for a reply, highlighted for a moment, once", async () => {
    vi.useFakeTimers();
    try {
      const { chat } = await import("../chat");
      const { chatView, showInChat, SHOWN_MS, JUMP_MS } = await import("./chatView");
      const { openThread } = await import("../threadOpen");
      app.state.projects = [p];
      chat.threads.set("p", [
        { type: "sent", id: "m1", at: 1, text: "is yoke-1 done?", to: "p", label: "AD" },
        { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "yoke-1 shipped." },
        { type: "sent", id: "m2", at: 3, text: "thanks", to: "p", label: "AD" },
      ] as never);
      const seen: string[] = [];
      const spy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
        seen.push(this.dataset.msg ?? "");
      });

      const draw = () => {
        const view = chatView(p as never);
        document.body.replaceChildren(view);
        return view;
      };
      showInChat("p", "m1#0");
      expect(app.setView).toHaveBeenCalledWith("chat");
      draw();
      // The jump waits for the project's channels to be read.
      for (let i = 0; i < 5; i++) await Promise.resolve();
      const el = draw();
      await Promise.resolve();
      expect(seen).toEqual(["m1"]);
      expect(openThread("p")).toMatchObject({ root: "m1", show: "m1#0" });
      const asked = el.querySelector<HTMLElement>('[data-msg="m1"]')!;
      expect(asked.textContent).toContain("is yoke-1 done?");
      expect(asked.classList).toContain("shown");

      // A redraw while it's highlighted (a reply arriving) keeps the highlight, and the place: no second jump.
      vi.advanceTimersByTime(SHOWN_MS / 2);
      const again = draw();
      await Promise.resolve();
      expect(seen).toEqual(["m1"]);
      expect(again.querySelector('[data-msg="m1"]')!.classList).toContain("shown");
      vi.advanceTimersByTime(SHOWN_MS / 2);
      expect(again.querySelector('[data-msg="m1"]')!.classList).not.toContain("shown");
      expect(draw().querySelector(".shown")).toBeNull();

      // Showing a message again while it's lit: the first one's timer doesn't put the new highlight out early.
      showInChat("p", "m1");
      draw();
      vi.advanceTimersByTime(SHOWN_MS / 2);
      showInChat("p", "m1");
      const lit = draw();
      vi.advanceTimersByTime(SHOWN_MS / 2);
      expect(lit.querySelector('[data-msg="m1"]')!.classList).toContain("shown");
      vi.advanceTimersByTime(SHOWN_MS);
      await Promise.resolve();

      // A message that isn't drawn in time is dropped, not jumped to on some later visit.
      seen.length = 0;
      showInChat("p", "m3");
      draw();
      vi.advanceTimersByTime(JUMP_MS);
      chat.threads.set("p", [...(chat.threads.get("p") as never[]), { type: "sent", id: "m3", at: 4, text: "late", to: "p", label: "AD" }] as never);
      const later = draw();
      await Promise.resolve();
      expect(seen).toEqual([]);
      expect(later.querySelector(".shown")).toBeNull();
      spy.mockRestore();
    } finally {
      document.body.replaceChildren();
      vi.useRealTimers();
    }
  });

  it("leaves the page it was pressed on, such as a person's in People", async () => {
    const { showInChat } = await import("./chatView");
    app.setView.mockClear();
    app.state.mode = { kind: "people" };
    // The chat is drawn only outside People, so the page is left before it is asked for.
    app.setView.mockImplementationOnce(() => expect(app.state.mode).toEqual({ kind: "view" }));
    showInChat("p", "m1");
    expect(app.setView).toHaveBeenCalledWith("chat");
    expect(app.state.mode).toEqual({ kind: "view" });
  });

  it("holds a jump until the project's channels are read, then opens the message's channel", async () => {
    const { chat } = await import("../chat");
    const { chatView, showInChat } = await import("./chatView");
    const q = { ...p, id: "q" };
    app.state.projects = [p, q];
    chat.threads.set("q", [
      { type: "sent", id: "m1", at: 1, text: "hello all", to: "q", label: "AD" },
      { type: "sent", id: "m2", at: 2, text: "launch on Friday", to: "q", label: "AD" },
    ] as never);
    let answer: (v: unknown) => void = () => {};
    app.call.mockImplementation(((cmd: string) => cmd === "channels_list" ? new Promise((r) => { answer = r; }) : Promise.resolve(null)) as never);
    try {
      showInChat("q", "m2");
      // Unread, every message looks to be in General: the jump isn't spent on it.
      expect(chatView(q as never).querySelector(".shown")).toBeNull();
      answer({ channels: [{ id: "general", name: "General", at: 0 }, { id: "c-launch", name: "launch", at: 2 }], placed: { m2: "c-launch" } });
      for (let i = 0; i < 5; i++) await Promise.resolve();
      const view = chatView(q as never);
      expect(view.querySelector('[data-msg="m2"].shown')).not.toBeNull();
      expect(view.querySelector('[data-msg="m1"]')).toBeNull();
    } finally {
      app.call.mockImplementation(async () => null);
    }
  });

  it("opens a shared answer where it is now, and says when it is gone", async () => {
    vi.useFakeTimers();
    try {
      const { chat } = await import("../chat");
      const { chatView, showInChat } = await import("./chatView");
      const { openThread } = await import("../threadOpen");
      app.state.projects = [p];
      app.state.view = "chat";
      const reply = (file: string, at: number, is_final: boolean) => ({ type: "reply", id: "s1", at, file, seq: null, is_final, text: file });
      const sent = { type: "sent", id: "s1", at: 1, text: "Is it out?", to: "p", label: "AD" };
      const missing = vi.fn();
      const link = "s1#1000905379830";
      chat.threads.set("p", [sent, reply("s1.md", 2, true), reply("s1.1.md", 3, false)] as never);
      chatView(p as never);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      showInChat("p", link, missing);
      chatView(p as never);
      expect(openThread("p")).toMatchObject({ root: "s1", show: "s1#1" });
      vi.advanceTimersByTime(10_000);
      expect(missing).not.toHaveBeenCalled();

      chat.threads.set("p", [sent, reply("s1.1.md", 3, false)] as never);
      showInChat("p", link, missing);
      expect(chatView(p as never).querySelector(".shown")).toBeNull();
      vi.advanceTimersByTime(10_000);
      expect(missing).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      app.state.view = "board";
    }
  });

  it("opens an older link's place only where it is surely that answer's, and else the thread at no answer", async () => {
    vi.useFakeTimers();
    try {
      const { chat } = await import("../chat");
      const { chatView, showInChat } = await import("./chatView");
      const { openThread } = await import("../threadOpen");
      app.state.projects = [p];
      app.state.view = "chat";
      const reply = (file: string, at: number, is_final: boolean) => ({ type: "reply", id: "o1", at, file, seq: null, is_final, text: file });
      const still = [{ type: "sent", id: "o1", at: 1, text: "Is it out?", to: "p", label: "AD" }, reply("o1.1.md", 2, false), reply("o1.md", 3, true)];
      const missing = vi.fn();
      const open = async (events: unknown[], shared: boolean) => {
        chat.threads.set("p", events as never);
        chatView(p as never);
        for (let i = 0; i < 5; i++) await Promise.resolve();
        showInChat("p", "o1#1", shared ? missing : undefined);
        chatView(p as never);
        chatView(p as never);
        return openThread("p");
      };
      expect(await open(still, true)).toMatchObject({ root: "o1", show: "o1#1" });
      const late = [...still, reply("o1.2.md", 4, false)];
      const unsure = await open(late, true);
      expect(unsure?.root).toBe("o1");
      expect(unsure?.show ?? "").not.toContain("#");
      // The app's own jumps name the place an answer has now.
      expect(await open(late, false)).toMatchObject({ root: "o1", show: "o1#1" });
      // So does an answer's pill in a task's Discussion, which can also report its message missing.
      const { showTaskMessage } = await import("./taskMessage");
      expect((await open(late, true))?.show ?? "").not.toContain("#");
      showTaskMessage(p as never, "o1#1");
      chatView(p as never);
      expect(openThread("p")).toMatchObject({ root: "o1", show: "o1#1" });
      vi.advanceTimersByTime(10_000);
      expect(missing).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      app.state.view = "board";
    }
  });

  it("reports a shared message missing only when it never appeared", async () => {
    vi.useFakeTimers();
    try {
      const { chat } = await import("../chat");
      const { chatView, showInChat, JUMP_MS } = await import("./chatView");
      app.state.view = "chat";
      const missing = vi.fn();
      chat.threads.set("p", []);
      showInChat("p", "arriving", missing);
      chatView(p as never);
      vi.advanceTimersByTime(JUMP_MS + 1);
      chat.threads.set("p", [{ type: "sent", id: "arriving", at: 1, text: "Shared update", to: "p", label: "AD" }]);
      expect(chatView(p as never).querySelector('[data-msg="arriving"].shown')).not.toBeNull();
      await Promise.resolve();
      vi.advanceTimersByTime(10_000);
      expect(missing).not.toHaveBeenCalled();

      showInChat("p", "deleted", missing);
      chatView(p as never);
      vi.advanceTimersByTime(10_000);
      expect(missing).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      app.state.view = "board";
    }
  });
});
