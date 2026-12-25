// @vitest-environment happy-dom
import { beforeAll, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const roster = { agents: [{ name: "sous", role: "sous", state: "idle" }, { name: "Dragon", role: "eng", state: "idle", backend: "claude" }, { name: "otter", role: "eng", state: "idle", backend: "codex" }] };
const app = { call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", view: "board", projects: [p], selected: "p", joined: null as unknown, status: new Map<string, unknown>([["p", roster]]), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
beforeAll(async () => {
  await import("./boardView");
}, 30_000);

it("offers @Dragon in a card, keeps the pill once sent, asks Dragon alone, and shows who has it and the answer", async () => {
  const { boardView } = await import("./boardView");
  const { openBead, stopBoard } = await import("../board");
  const { chat } = await import("../chat");
  const { beads, cardBox } = await import("../boardTestFixtures");
  const held = { ...beads[0], assignee: "otter" };
  const sends: Record<string, unknown>[] = [];
  app.call.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "beads_list") return [held];
    if (cmd === "bead_show") return { bead: held, comments: [] };
    if (cmd !== "chat_send") return null;
    sends.push(args);
    return { type: "sent", id: args.message, at: Date.now(), text: args.text, to: "p", label: "Dragon", cook: args.cook, group_id: args.groupId };
  });
  const el = document.createElement("div");
  document.body.append(el);
  app.render.mockImplementation(() => el.replaceChildren(boardView(p as never)));
  app.render();
  const line = () => el.querySelector(".drawer .discussion-line.mine");
  const status = () => line()?.querySelector(".discussion-status")?.textContent;
  const hears = (extra: object) => {
    chat.threads.set("p", [...chat.threads.get("p")!, { type: "reply", id: sends[0].message, at: Date.now(), seq: null, ...extra } as never]);
    app.render();
  };
  try {
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead("demo-1");
    await vi.waitFor(() => expect(cardBox(el)).not.toBeNull());
    const box = cardBox(el)!;
    const press = (key: string) => box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    const type = (words: string) => {
      box.value = words;
      box.selectionStart = box.selectionEnd = words.length;
      box.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type("Could @dra");
    expect([...el.querySelectorAll(".drawer .mentions li b")].map((b) => b.textContent)).toEqual(["@Dragon"]);
    press("Enter");
    expect(box.value).toBe("Could @Dragon ");
    expect(sends).toEqual([]);
    type("Could @Dragon look?");
    expect(el.querySelector(".drawer .vc-ghost-draft .agent-mention")?.textContent).toBe("@Dragon");

    press("Enter");
    await vi.waitFor(() => expect(status()).toBe("Sent to Dragon"));
    expect(sends.map((s) => [s.cook, s.text])).toEqual([["Dragon", "re: task-1 Could @Dragon look?"]]);
    expect(line()!.querySelector(".text .agent-pill")?.textContent).toBe("@Dragon");
    expect(line()!.querySelector(".working")?.textContent).toContain("Waiting for Dragon to pick it up");

    hears({ file: "a.1.md", is_final: false, text: "Looking." });
    expect(status()).toBe("Picked up by Dragon");
    hears({ file: "a.md", is_final: true, text: "Looks right." });
    expect(status()).toBe("Answered by Dragon");
    expect(line()!.querySelector(".working")).toBeNull();
    expect(line()!.querySelector(".text .agent-pill")).not.toBeNull();
    const answer = line()!.nextElementSibling!;
    expect([answer.querySelector(".who b")?.textContent, answer.querySelector(".text")?.textContent]).toEqual(["Dragon", "Looks right."]);
  } finally {
    stopBoard();
    chat.threads.delete("p");
    el.remove();
  }
});

it("sends an invited person's message to the agent they name further in, not to the task's holder", async () => {
  const { boardView } = await import("./boardView");
  const { openBead, stopBoard } = await import("../board");
  const { beads, cardBox, cardSend, typeInCard } = await import("../boardTestFixtures");
  const held = { ...beads[0], assignee: "otter" };
  const sends: Record<string, unknown>[] = [];
  const joined = { room: "p", member: "m9", name: "Sam", host: null, access: "collaborator", admitted: true, connected: true, outbox: [] };
  app.state.joined = joined;
  app.call.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "beads_list") return [held];
    if (cmd === "guest_view") return joined;
    if (cmd === "chat_send") sends.push(args);
    return cmd === "bead_show" ? { bead: held, comments: [] } : null;
  });
  const el = document.createElement("div");
  app.render.mockImplementation(() => el.replaceChildren(boardView(p as never)));
  app.render();
  try {
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead("demo-1");
    await vi.waitFor(() => expect(cardBox(el)).not.toBeNull());
    typeInCard(el, "Could @Dragon look?");
    cardSend(el).click();
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    expect([sends[0].cook, sends[0].text]).toEqual(["Dragon", "@Dragon re: task-1 Could @Dragon look?"]);
  } finally {
    stopBoard();
    app.state.joined = null;
  }
});

it("doesn't offer an Owner's own agent in a card, where the task's holder could get the message instead", async () => {
  const { boardView } = await import("./boardView");
  const { openBead, stopBoard } = await import("../board");
  const { knownMentions } = await import("./chatView");
  const { beads, cardBox } = await import("../boardTestFixtures");
  const joined = { room: "p", member: "m9", name: "Sam", host: null, access: "collaborator", admitted: true, connected: true, outbox: [] };
  app.state.joined = joined;
  app.state.status.set("p", { ...roster, owner_agents: [{ member: "m-dana", owner: "Dana", name: "drake", runtime: "codex" }] });
  app.call.mockImplementation(async (cmd: string) =>
    cmd === "beads_list" ? [beads[0]] : cmd === "guest_view" ? joined : cmd === "bead_show" ? { bead: beads[0], comments: [] } : null);
  const el = document.createElement("div");
  app.render.mockImplementation(() => el.replaceChildren(boardView(p as never)));
  app.render();
  try {
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead("demo-1");
    await vi.waitFor(() => expect(cardBox(el)).not.toBeNull());
    expect(knownMentions(p as never).map((m) => m.handle)).toContain("drake");
    const box = cardBox(el)!;
    box.value = "@dra";
    box.selectionStart = box.selectionEnd = 4;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    expect([...el.querySelectorAll(".drawer .mentions li b")].map((b) => b.textContent)).toEqual(["@Dragon"]);
  } finally {
    stopBoard();
    app.state.joined = null;
    app.state.status.set("p", roster);
  }
});

it("says on a server project's card where a request to an agent stands, and nothing of what people write", async () => {
  const { messageStatus } = await import("./chatView");
  const { chat } = await import("../chat");
  const server = { requests: {} as Record<string, { state: string }>, mine: false, people: [], at: "yoke.is" };
  app.state.joined = { room: "p", member: "m9", name: "Sam", host: null, server, access: "collaborator", admitted: true };
  const sent = { type: "sent", at: Date.now(), to: "p", text: "re: task-1 look?", author: { id: "m9", name: "Sam", role: "guest" } };
  chat.threads.set("p", [{ ...sent, id: "ask", label: "Dragon", cook: "Dragon" }, { ...sent, id: "talk", label: "Yoke" }] as never);
  const says = (id: string) => {
    const status = messageStatus(p as never, [id]);
    return status && [status.words, ...status.lines.map((l) => l.textContent)];
  };
  try {
    expect(says("ask")).toEqual(["", "Waiting for Dragon's Mac to take it"]);
    server.requests.ask = { state: "taken" };
    expect(says("ask")).toEqual(["", "Dragon has it"]);
    expect(says("talk")).toBeNull();
    server.requests.ask = { state: "done" };
    chat.threads.set("p", [...chat.threads.get("p")!, { type: "reply", id: "ask", at: Date.now(), file: "a.md", seq: null, is_final: true, text: "Fine." }]);
    expect(says("ask")).toEqual(["Answered by Dragon"]);
  } finally {
    chat.threads.delete("p");
    app.state.joined = null;
  }
});
