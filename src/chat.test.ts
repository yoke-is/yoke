// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), state: { projects: [], role: "host", mode: { kind: "view" }, view: "chat" } }));
vi.mock("./app", () => app);

describe("replaceThread", () => {
  it("counts a marked answer that arrives by a room or guest refresh once, not again on the next", async () => {
    const { chat, replaceThread } = await import("./chat");
    const { ROOM_MARKER } = await import("./thread");
    const counted: string[] = [];
    chat.onRoomConversation = (id) => void counted.push(id);
    const sent = { type: "sent" as const, id: "m1", at: 1, text: "hm", to: "p", label: "Concierge" };
    replaceThread("p", [sent]);
    const history = [sent, { type: "reply" as const, id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: `${ROOM_MARKER}\nRoom talk.` }];
    replaceThread("p", history);
    replaceThread("p", history);
    expect(counted).toEqual(["p"]);
    // A late, older snapshot rolls the thread back; the answer coming back isn't new.
    replaceThread("p", [sent]);
    replaceThread("p", history);
    expect(counted).toEqual(["p"]);
  });

  it("counts a new answer after the thread's history loaded, but not the loaded ones", async () => {
    const { chat, loadThreads, replaceThread } = await import("./chat");
    const { ROOM_MARKER } = await import("./thread");
    const counted: string[] = [];
    chat.onRoomConversation = (id) => void counted.push(id);
    const sent = { type: "sent" as const, id: "m1", at: 1, text: "hm", to: "r", label: "Concierge" };
    const answer = (file: string) => ({ type: "reply" as const, id: "m1", at: 2, file, seq: null, is_final: true, text: `${ROOM_MARKER}\nRoom talk.` });
    app.call.mockImplementation(async (cmd: string) => (cmd === "chat_history" ? [sent, answer("old.md")] : Promise.reject(new Error(cmd))));
    await loadThreads([{ id: "r" } as never]);
    app.call.mockReset();
    replaceThread("r", [sent, answer("old.md"), answer("new.md")]);
    expect(counted).toEqual(["r"]);
  });

  it("takes the first snapshot as history even when the thread already shows a local line", async () => {
    const { chat, replaceThread } = await import("./chat");
    const { ROOM_MARKER } = await import("./thread");
    const counted: string[] = [];
    chat.onRoomConversation = (id) => void counted.push(id);
    const sent = { type: "sent" as const, id: "m9", at: 9, text: "hm", to: "s", label: "Concierge" };
    const old = (file: string) => ({ type: "reply" as const, id: "m1", at: 2, file, seq: null, is_final: true, text: `${ROOM_MARKER}\nOld.` });
    // Sent before the thread's history came in: the only line shown.
    chat.threads.set("s", [sent]);
    const asked = { ...sent, id: "m1", at: 1 };
    replaceThread("s", [asked, old("a.md"), old("b.md"), sent]);
    expect(counted).toEqual([]);
  });

  it("takes a thread's first snapshot as history", async () => {
    const { chat, replaceThread } = await import("./chat");
    const { ROOM_MARKER } = await import("./thread");
    const counted: string[] = [];
    chat.onRoomConversation = (id) => void counted.push(id);
    const sent = { type: "sent" as const, id: "m1", at: 1, text: "hm", to: "q", label: "Concierge" };
    replaceThread("q", [sent, { type: "reply" as const, id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: `${ROOM_MARKER}\nOld.` }]);
    expect(counted).toEqual([]);
  });
});

describe("startPolling", () => {
  it("reads the outbox on its own call, so a slow kitchen doesn't hold back a thread's replies", async () => {
    vi.useFakeTimers();
    try {
      const app = await import("./app");
      const { chat, startPolling } = await import("./chat");
      (app.state as { projects: unknown[] }).projects = [{ id: "q" }];
      chat.threads.set("q", [{ type: "sent", id: "m9", at: Date.now(), text: "hi", to: "q", label: "Concierge" }]);
      chat.pollError.set("m9", "host down");
      const calls: string[] = [];
      vi.mocked(app.call).mockImplementation(((cmd: string) => {
        calls.push(cmd);
        // The outbox's kitchen never answers.
        return cmd === "chat_outbox" ? new Promise(() => {}) : Promise.resolve({ events: chat.threads.get("q"), errors: [["m9", "refused"]] });
      }) as never);
      startPolling();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(calls).toContain("chat_outbox");
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(calls).toContain("chat_poll");
      expect(chat.pollError.get("m9")).toBe("refused");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("noteBeads", () => {
  it("reports a change when only what the status light reads changes", async () => {
    const { chat, noteBeads } = await import("./chat");
    const b = (labels: string[]) => ({ id: "x-1", title: "t", description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels, parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    expect(noteBeads("lc", [b([])])).toBe(true);
    expect(noteBeads("lc", [b(["needs-you"])])).toBe(true);
    expect(chat.needsYou.get("lc")).toBe(1);
    expect(noteBeads("lc", [b(["needs-you"])])).toBe(false);
  });
});

describe("sendMessage to Grok", () => {
  it("asks xAI with the thread's earlier turns and shows the answer from Grok, never touching Plow", async () => {
    const { chat, sendMessage } = await import("./chat");
    const p = { id: "g", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } } as never;
    Object.assign(app.state, { projects: [p], status: new Map() });
    chat.bots = { aliases: { grok: "xai" }, plow_home: null };
    chat.threads.set("g", [
      { type: "sent", id: "m1", at: 1, text: "plan it", to: "g", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "a.md", seq: null, is_final: true, text: "Planned." },
    ]);
    const calls: [string, Record<string, unknown>][] = [];
    vi.mocked(app.call).mockImplementation((async (cmd: string, args: Record<string, unknown>) => {
      calls.push([cmd, args]);
      return cmd === "grok_ask" ? { text: "Looks good.", model: "grok-4.7" } : null;
    }) as never);
    expect(await sendMessage(p, "@grok thoughts?")).toBe(true);
    await vi.waitFor(() => expect(chat.threads.get("g")!.some((e) => e.type === "bot" && e.role === "bot")).toBe(true));
    expect(calls.map(([c]) => c)).not.toContain("bot_send");
    const ask = calls.find(([c]) => c === "grok_ask")![1].messages as { role: string; content: string }[];
    expect(ask.slice(1)).toEqual([
      { role: "user", content: "[User to Concierge] plan it" },
      { role: "user", content: "[Concierge] Planned." },
      { role: "user", content: "thoughts?" },
    ]);
    expect(chat.threads.get("g")!.filter((e) => e.type === "bot").map((e) => e.type === "bot" && [e.role, e.from, e.text])).toEqual([
      ["me", "me", "@grok thoughts?"],
      ["bot", "Grok", "Looks good."],
    ]);
  });
});
