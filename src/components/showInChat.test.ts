// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), initBeads: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map(), view: "board" } };
vi.mock("../app", () => app);
vi.mock("../board", () => ({ openBead: vi.fn() }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

describe("showing a message from a card", () => {
  it("switches to the chat and brings that message into view, highlighted for a moment, once", async () => {
    vi.useFakeTimers();
    try {
      const { chat } = await import("../chat");
      const { chatView, showInChat, SHOWN_MS } = await import("./chatView");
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

      showInChat("p", "m1#0");
      expect(app.setView).toHaveBeenCalledWith("chat");
      const el = chatView(p as never);
      await Promise.resolve();
      expect(seen).toEqual(["m1#0"]);
      const reply = el.querySelector<HTMLElement>('[data-msg="m1#0"]')!;
      expect(reply.textContent).toContain("yoke-1 shipped.");
      expect(reply.classList).toContain("shown");
      expect(el.querySelector('[data-msg="m1"]')?.textContent).toContain("is yoke-1 done?");

      // A redraw while it's highlighted (a reply arriving) keeps the highlight, and the place: no second jump.
      vi.advanceTimersByTime(SHOWN_MS / 2);
      const again = chatView(p as never);
      await Promise.resolve();
      expect(seen).toEqual(["m1#0"]);
      expect(again.querySelector('[data-msg="m1#0"]')!.classList).toContain("shown");
      vi.advanceTimersByTime(SHOWN_MS / 2);
      expect(again.querySelector('[data-msg="m1#0"]')!.classList).not.toContain("shown");
      expect(chatView(p as never).querySelector(".shown")).toBeNull();
      spy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
