// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), state: { projects: [], role: "host", mode: { kind: "view" }, view: "chat" } }));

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

  it("counts a new answer on the first look at a thread already shown, but not the shown ones", async () => {
    const { chat, replaceThread } = await import("./chat");
    const { ROOM_MARKER } = await import("./thread");
    const counted: string[] = [];
    chat.onRoomConversation = (id) => void counted.push(id);
    const sent = { type: "sent" as const, id: "m1", at: 1, text: "hm", to: "r", label: "Concierge" };
    const answer = (file: string) => ({ type: "reply" as const, id: "m1", at: 2, file, seq: null, is_final: true, text: `${ROOM_MARKER}\nRoom talk.` });
    chat.threads.set("r", [sent, answer("old.md")]);
    replaceThread("r", [sent, answer("old.md"), answer("new.md")]);
    expect(counted).toEqual(["r"]);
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
