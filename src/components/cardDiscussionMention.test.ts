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
  app.state.joined = [joined];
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

/** A card for a task otter holds, with Dana's own agents drake and wren in the project, and `people` let in. */
async function cardWithOwnerAgents(role: "host" | "guest", people: string[] = []) {
  const { boardView } = await import("./boardView");
  const { openBead, stopBoard } = await import("../board");
  const { hostOwnerAgents } = await import("../room");
  const { beads, cardBox, cardSend, typeInCard } = await import("../boardTestFixtures");
  const held = { ...beads[0], assignee: "otter" };
  const owner_agents = ["drake", "wren"].map((name) => ({ member: "m-dana", owner: "Dana", name, runtime: "codex" }));
  const joined = { room: "p", member: "m9", name: "Sam", host: null, access: "collaborator", admitted: true, connected: true, outbox: [], people };
  const state = app.state as Record<string, unknown>;
  state.joined = role === "guest" ? [joined] : null;
  state.relayUp = true;
  app.state.status.set("p", { ...roster, owner_agents });
  const sends: unknown[][] = [];
  app.call.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "beads_list") return [held];
    if (cmd === "bead_show") return { bead: held, comments: [] };
    if (cmd === "guest_view") return role === "guest" ? joined : null;
    if (cmd === "room_view") return { online: true, members: people.map((name, i) => ({ id: `m${i}`, name, admitted: true, role: "collaborator" })), links: [], held: [], owner_agents };
    if (cmd === "owner_agent_ask") sends.push([args.agent, args.text]);
    if (cmd === "chat_send") sends.push([args.cook, args.text]);
    return null;
  });
  if (role === "host") await vi.waitFor(() => expect(hostOwnerAgents(p as never)).toHaveLength(2));
  const el = document.createElement("div");
  document.body.append(el);
  app.render.mockImplementation(() => el.replaceChildren(boardView(p as never)));
  app.render();
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(cardBox(el)).not.toBeNull());
  return {
    sends,
    offered(words: string) {
      const box = cardBox(el)!;
      box.value = words;
      box.selectionStart = box.selectionEnd = words.length;
      box.dispatchEvent(new Event("input", { bubbles: true }));
      return [...el.querySelectorAll(".drawer .mentions li b")].map((b) => b.textContent);
    },
    send(words: string) {
      typeInCard(el, words);
      cardSend(el).click();
    },
    draft: () => cardBox(el)!.value,
    says: () => el.querySelector(".drawer")!.textContent,
    close() {
      stopBoard();
      el.remove();
      Object.assign(state, { joined: null, relayUp: undefined });
      app.state.status.set("p", roster);
    },
  };
}

it("offers the host an Owner's own agent anywhere in a card's message, which goes to it alone and not to the holder", async () => {
  const card = await cardWithOwnerAgents("host");
  try {
    expect(card.offered("@dra")).toEqual(["@Dragon", "@drake"]);
    expect(card.offered("Could @dra")).toEqual(["@Dragon", "@drake"]);
    card.send("@drake check this?");
    await vi.waitFor(() => expect(card.sends).toEqual([["drake", "re: task-1 @drake check this?"]]));
    card.send("Could @drake check this?");
    await vi.waitFor(() => expect(card.sends.slice(1)).toEqual([["drake", "re: task-1 Could @drake check this?"]]));
    // Beside one of the project's agents it is only spoken of, as in the chat.
    card.send("Could @Dragon ask @drake?");
    await vi.waitFor(() => expect(card.sends.slice(2)).toEqual([["Dragon", "re: task-1 Could @Dragon ask @drake?"]]));
    // Two of them reach neither, so the words stay in the box with what to do.
    card.send("Could @wren and @drake check this?");
    await vi.waitFor(() => expect(card.says()).toContain("To ask @wren, start your message with its name."));
    expect(card.draft()).toBe("Could @wren and @drake check this?");
    // In code it asks no one: the holder has it, as with any words that name no agent.
    card.send("What is `@drake`?");
    await vi.waitFor(() => expect(card.sends.slice(3)).toEqual([["otter", "@otter re: task-1 What is `@drake`?"]]));
  } finally {
    card.close();
  }
});

it.each(["host", "guest"] as const)("keeps a person's whole name whole in a card's box, and sends it to no agent with their first name (%s)", async (role) => {
  // The people are read once: a room an earlier test loaded has none.
  vi.resetModules();
  const card = await cardWithOwnerAgents(role, ["Dragon Lee", "Drake Lee", "Drake Poe"]);
  const pills = (words: string) => {
    card.offered(words);
    return [...document.querySelectorAll(".drawer .vc-ghost-draft .vc-mark")].map((m) => [m.textContent, m.classList.contains("agent-mention")]);
  };
  const last = async (words: string) => {
    const n = card.sends.length;
    card.send(words);
    await vi.waitFor(() => expect(card.sends).toHaveLength(n + 1));
    return card.sends[n];
  };
  try {
    await vi.waitFor(() => expect(pills("Ask @Dragon Lee, then @Dragon")).toEqual([["@Dragon Lee", false], ["@Dragon", true]]));
    // Words that open with a person's name are for them; further in, they leave it with the holder.
    expect(await last("@Dragon Lee can you look?")).toEqual([undefined, "re: task-1 @Dragon Lee can you look?"]);
    expect(await last("Could @Dragon Lee look?")).toEqual(["otter", "@otter re: task-1 Could @Dragon Lee look?"]);
    // The same where the first name is an Owner's own agent's, which two people sharing it leaves to the agent.
    expect(await last("@Drake Lee can you look?")).toEqual([undefined, "re: task-1 @Drake Lee can you look?"]);
    expect(await last("Could @Drake Lee look?")).toEqual(["otter", "@otter re: task-1 Could @Drake Lee look?"]);
    // The agent's own @name beside it still reaches the agent.
    expect((await last("@Dragon Lee and @Dragon, look?"))[0]).toBe("Dragon");
  } finally {
    card.close();
  }
}, 30_000);

it("offers an invited person an Owner's own agent at the start of a card's message, and keeps one that names it further in", async () => {
  const card = await cardWithOwnerAgents("guest");
  try {
    expect(card.offered("@dra")).toEqual(["@Dragon", "@drake"]);
    expect(card.offered("Could @dra")).toEqual([]);
    card.send("Could @drake check this?");
    await vi.waitFor(() => expect(card.says()).toContain("To ask @drake, start your message with its name."));
    expect(card.draft()).toBe("Could @drake check this?");
    expect(card.sends).toEqual([]);
    card.send("@drake check this?");
    await vi.waitFor(() => expect(card.sends).toEqual([["drake", "re: task-1 @drake check this?"]]));
  } finally {
    card.close();
  }
});

it("says on a server project's card where a request to an agent stands, and nothing of what people write", async () => {
  const { messageStatus } = await import("./chatView");
  const { chat } = await import("../chat");
  const server = { requests: {} as Record<string, { state: string }>, mine: false, people: [], at: "yoke.is" };
  app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: null, server, access: "collaborator", admitted: true }];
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

it("never says Sent for a message still being sent, or one that didn't go", async () => {
  const { messageStatus } = await import("./chatView");
  const { chat } = await import("../chat");
  const at = Date.now();
  const sent = { type: "sent", id: "ask", at, to: "p", label: "Dragon", cook: "Dragon", text: "re: task-1 look?" };
  const says = (state: string) => {
    chat.threads.set("p", [sent, { type: "delivery", id: "ask", at, attempt: 1, state }] as never);
    const status = messageStatus(p as never, ["ask"])!;
    return [status.words, status.lines[0].textContent];
  };
  try {
    expect(says("saved")).toEqual(["", expect.stringContaining("Sending to Dragon")]);
    expect(says("sending")).toEqual(["", expect.stringContaining("Sending to Dragon")]);
    expect(says("refused")).toEqual(["", expect.stringContaining("Not sent to Dragon.")]);
    expect(says("queued")).toEqual(["Sent to Dragon", expect.stringContaining("Waiting for Dragon to pick it up")]);
  } finally {
    chat.threads.delete("p");
  }
});

it("tells a screen reader which @ row is chosen in a card's box, and closes the menu when the draft is replaced", async () => {
  const { DRAFT_REPLACED } = await import("../voice/draftReplaced");
  const { cardBox } = await import("../boardTestFixtures");
  const card = await cardWithOwnerAgents("host");
  try {
    const box = cardBox(document.body)!;
    const row = () => document.getElementById(box.getAttribute("aria-activedescendant") ?? "")?.querySelector("b")?.textContent;
    expect(card.offered("@dra")).toEqual(["@Dragon", "@drake"]);
    expect([row(), box.getAttribute("role"), document.getElementById(box.getAttribute("aria-controls")!)?.getAttribute("role")]).toEqual(["@Dragon", "combobox", "listbox"]);
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(row()).toBe("@drake");
    // The keys that end an input method's word, as WebKit sends them, pick nothing and stay in the box.
    const reached = vi.fn();
    document.body.addEventListener("keydown", reached);
    for (const key of ["Enter", "Escape"]) box.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode: 229, bubbles: true, cancelable: true }));
    document.body.removeEventListener("keydown", reached);
    expect([box.value, row(), reached.mock.calls.length]).toEqual(["@dra", "@drake", 0]);
    box.value = "";
    box.dispatchEvent(new Event(DRAFT_REPLACED));
    expect([box.getAttribute("role"), box.hasAttribute("aria-activedescendant")]).toEqual(["textbox", false]);
    expect(document.querySelector<HTMLElement>(".drawer .mentions")!.hidden).toBe(true);
  } finally {
    card.close();
  }
});

it("shows a person's whole name as their pill in a card, though an agent has their first name", async () => {
  const { withMentions } = await import("./chatView");
  app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: null, access: "collaborator", admitted: true, people: ["Dragon Lee"] }];
  try {
    const drawn = withMentions(p as never, "Ask @Dragon Lee, then @Dragon", (text) => [text]);
    expect(drawn.map((x) => (typeof x === "string" ? x : [(x as HTMLElement).classList.contains("person-mention"), ((x as HTMLElement).querySelector(".person-name") ?? x).textContent]))).toEqual(["Ask ", [true, "@Dragon Lee"], ", then ", [false, "@Dragon"]]);
  } finally {
    app.state.joined = null;
  }
});

it("says nothing of who has a message written to people", async () => {
  const { messageStatus } = await import("./chatView");
  const { chat } = await import("../chat");
  chat.threads.set("p", [{ type: "sent", id: "talk", at: Date.now(), to: "p", label: "", text: "re: task-1 @sam look?", unwatched: true }] as never);
  try {
    expect(messageStatus(p as never, ["talk"])).toBeNull();
  } finally {
    chat.threads.delete("p");
  }
});
