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
  const { beads, cardBox, cardSend, typeInCard } = await import("../boardTestFixtures");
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
    typeInCard(el, words);
    cardSend(el).click();
  };
  try {
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead("demo-1");
    await vi.waitFor(() => expect(cardBox(el)).not.toBeNull());

    post("Is it blue yet?");
    await vi.waitFor(() => expect(lines()).toEqual([["Is it blue yet?", true, false]]));
    await vi.waitFor(() => expect(sent).toBeDefined());
    handOver.resolve({ type: "sent", id: sent.message, at: Date.now(), text: sent.text, to: "p", label: "Concierge" });
    await vi.waitFor(() => expect(lines()).toEqual([["Is it blue yet?", false, true]]));
    await vi.waitFor(() => expect(cardBox(el)!.value).toBe(""));

    post("And green?");
    await vi.waitFor(() => expect(lines()).toEqual([["Is it blue yet?", false, true], ["And green?", true, false]]));
    await vi.waitFor(() => expect(sent.text).toContain("And green?"));
    handOver.reject({ kind: "failed", message: "the swarm is not open" });
    await vi.waitFor(() => expect(el.querySelector(".drawer .vc-banner")?.textContent).toContain("the swarm is not open"));
    expect(cardBox(el)!.value).toBe("And green?");
    expect(lines()).toEqual([["Is it blue yet?", false, true]]);
  } finally {
    stopBoard();
    chat.threads.delete("p");
  }
});

it("names a lead with no name Concierge in a task's discussion and beside its pictures", async () => {
  const { boardView } = await import("./boardView");
  const { openBead, stopBoard } = await import("../board");
  const { chat } = await import("../chat");
  const { beads } = await import("../boardTestFixtures");
  app.call.mockImplementation(async (cmd: string) => (cmd === "beads_list" ? beads : cmd === "bead_show" ? { bead: beads[0], comments: [] } : null));
  chat.threads.set("p", [
    { type: "sent", id: "m1", at: 1, text: "How does demo-1 look?", to: "p", label: "Yoke" },
    { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "Like this.\n\n![Blue](data:image/png;base64,YQ==)" },
  ]);
  const el = document.createElement("div");
  app.render.mockImplementation(() => el.replaceChildren(boardView(p as never)));
  app.render();
  try {
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead("demo-1");
    await vi.waitFor(() => expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(2));
    expect(el.querySelectorAll(".drawer .discussion-line")[1].textContent).toContain("Concierge");
    expect([...el.querySelectorAll<HTMLElement>(".drawer [title*='· From ']")].map((x) => x.title.replace(/^.* · /, ""))).toEqual(["From Concierge"]);
  } finally {
    stopBoard();
    chat.threads.delete("p");
  }
});
