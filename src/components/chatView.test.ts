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
