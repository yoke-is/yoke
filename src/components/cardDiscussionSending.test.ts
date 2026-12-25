// @vitest-environment happy-dom
import { beforeAll, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const app = { call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", view: "board", projects: [p], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
beforeAll(async () => {
  await import("./boardView");
}, 30_000);

it("lists a card's post as Sending… while it is handed over, once when it went, and not when it didn't", async () => {
  const { boardView } = await import("./boardView");
  const { openBead, stopBoard } = await import("../board");
  const { chat } = await import("../chat");
  const { beads } = await import("../boardTestFixtures");
  let handOver!: { resolve: (e: unknown) => void; reject: (e: unknown) => void };
  let sent!: Record<string, unknown>;
  app.call.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "beads_list") return beads;
    if (cmd === "bead_show") return { bead: beads[0], comments: [] };
    if (cmd !== "chat_send") return null;
    sent = args;
    return new Promise((resolve, reject) => (handOver = { resolve, reject }));
  });
  // Each app redraw builds a new page around the one Board.
  const el = document.createElement("div");
  app.render.mockImplementation(() => el.replaceChildren(boardView(p as never)));
  app.render();
  const lines = () => [...el.querySelectorAll(".drawer .discussion-line")].map((l) => [l.querySelector(".text")!.textContent, !!l.querySelector('[role="status"]'), !!l.querySelector(".msg-pill")]);
  const post = (words: string) => {
    const box = el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
    box.value = words;
    box.dispatchEvent(new Event("input"));
    el.querySelector(".drawer .discussion-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  };
  try {
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead("demo-1");
    await vi.waitFor(() => expect(el.querySelector(".drawer .discussion-box")).not.toBeNull());

    post("Is it blue yet?");
    await vi.waitFor(() => expect(lines()).toEqual([["Is it blue yet?", true, false]]));
    await vi.waitFor(() => expect(sent).toBeDefined());
    handOver.resolve({ type: "sent", id: sent.message, at: Date.now(), text: sent.text, to: "p", label: "Concierge" });
    await vi.waitFor(() => expect(lines()).toEqual([["Is it blue yet?", false, true]]));
    await vi.waitFor(() => expect(el.querySelector(".drawer .discussion-box button")!.textContent).toBe("Send"));

    post("And green?");
    await vi.waitFor(() => expect(lines()).toEqual([["Is it blue yet?", false, true], ["And green?", true, false]]));
    await vi.waitFor(() => expect(sent.text).toContain("And green?"));
    handOver.reject({ kind: "failed", message: "the swarm is not open" });
    await vi.waitFor(() => expect(el.querySelector(".drawer .discussion-error")?.textContent).toBe("the swarm is not open"));
    expect(lines()).toEqual([["Is it blue yet?", false, true]]);
  } finally {
    stopBoard();
    chat.threads.delete("p");
  }
});
