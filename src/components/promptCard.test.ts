// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async (..._a: unknown[]): Promise<unknown> => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), inboxShown: vi.fn(() => false), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
// Each test's `app.call` answers agent_prompts with the prompts alone: every screen was read.
const call = async (cmd: string, args: unknown) => {
  const r = await app.call(cmd, args);
  if (cmd !== "agent_prompts" || (r && typeof r === "object" && "prompts" in r)) return r;
  return { prompts: Array.isArray(r) ? r : [], unread: [] };
};
vi.mock("../app", () => ({ ...app, call }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const ask = {
  id: "pabc",
  project: "p",
  agent: "sous",
  question: "Do you want to proceed?",
  subject: "Bash command\ngit push origin main\nDo you want to proceed?",
  options: ["Yes", "Yes, and don't ask again", "No"],
};
const busySous = { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "busy", active: "t1", blocked: { reason: "Claude blocked, needs approval: Bash" } }] };
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  const { prompts } = await import("../agentPrompts");
  prompts.open.clear();
  prompts.note.clear();
  prompts.about.clear();
  prompts.tooLate?.clear();
  prompts.pressed.clear();
  prompts.late.clear();
  prompts.answered.clear();
  prompts.missed.clear();
  prompts.closed?.clear();
  prompts.order.clear();
  app.call.mockReset();
  app.state.role = "host";
  app.state.status.set("p", busySous);
});

describe("an agent waiting at a prompt", () => {
  it("reads the Concierge's screen and shows its question, what it's about, and one button per option", async () => {
    const { readPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask] : null));
    await readPrompts(p as never, busySous as never);
    expect(app.call).toHaveBeenCalledWith("agent_prompts", { id: "p", cooks: ["sous"] });
    const [card] = promptCards(p as never);
    expect(card.querySelector("h3")!.textContent).toBe("Concierge is waiting on you");
    expect(card.querySelector(".source")!.textContent).toBe("Asked on Concierge's terminal. Pick an answer here and Yoke presses it there.");
    expect(card.querySelector(".about")!.textContent).toBe("Bash command\ngit push origin main");
    expect(card.querySelector(".question")!.textContent).toBe("Do you want to proceed?");
    expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["1. Yes", "2. Yes, and don't ask again", "3. No"]);
  });

  it("never shows a prompt the lead has, nor that it ended, and shows one the lead escalates in the lead's words", async () => {
    const { leadAgents, prompts, readPrompts, realPrompts, waitingNames } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const st = { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }, { name: "willow", role: "eng", state: "busy", active: "t1", blocked: { reason: "Claude blocked, needs approval: Bash" } }] };
    app.state.status.set("p", st);
    const willows = { ...ask, agent: "willow", subject: "Bash command\ncat notes.txt | sort\nClaude Code can't be sure it read this command" };
    let up: unknown[] = [{ ...willows, route: { at: "lead" } }];
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? up : null));
    await readPrompts(p as never, st as never);
    expect(promptCards(p as never)).toEqual([]);
    expect(realPrompts("p")).toEqual([]);
    expect(waitingNames(p as never)).toEqual([]);
    expect(leadAgents(p as never)).toEqual(["willow"]);
    // Its agent goes on, so no screen needs reading, and the app is still asked until it is over.
    up = [];
    const on = { ...st, agents: [st.agents[0]] };
    app.call.mockClear();
    await readPrompts(p as never, on as never);
    await readPrompts(p as never, on as never);
    await readPrompts(p as never, on as never);
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "agent_prompts")).toHaveLength(2);
    expect(prompts.open.has("p")).toBe(false);
    expect(promptCards(p as never)).toEqual([]);

    up = [{ ...willows, route: { at: "lead" } }];
    await readPrompts(p as never, st as never);
    up = [{ ...willows, route: { at: "escalated", doing: "Buy garden.example.", why: "It costs $12.", recommendation: "Say yes." } }];
    app.render.mockClear();
    await readPrompts(p as never, st as never);
    expect(app.render).toHaveBeenCalled();
    const [card] = promptCards(p as never);
    expect([...card.querySelectorAll(":scope > h3, :scope > p")].map((x) => x.textContent)).toEqual([
      "willow is waiting on you", "Buy garden.example.", "Why it needs you: It costs $12.", "Concierge recommends: Say yes.",
    ]);
    expect(card.querySelector("details")!.open).toBe(false);
    expect(card.querySelector("details .about")!.textContent).toContain("cat notes.txt | sort");
    expect(card.querySelectorAll(".options button")).toHaveLength(3);
    expect(waitingNames(p as never)).toEqual(["willow"]);
  });

  it("shows the prompt of an agent that stopped taking tickets once the lead passes it on, and without one the agent still isn't taking tickets", async () => {
    const { leadAgents, prompts, readPrompts, realPrompts, waitingNames } = await import("../agentPrompts");
    const { heldLine, stateWord } = await import("../agentLogic");
    const { promptCards } = await import("./promptCard");
    const willow = { name: "willow", role: "eng", state: "idle", active: null, blocked: { reason: "Claude stopped picking up tickets; ticket requeued; restart the cook." } };
    const st = { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }, willow] };
    app.state.status.set("p", st);
    // As the app does, answers only for the agents it is asked about.
    let screen: unknown[] = [];
    app.call.mockImplementation(async (cmd, args) => (cmd === "agent_prompts" ? ((args as { cooks: string[] }).cooks.includes("willow") ? screen : []) : null));
    const says = () => [stateWord(willow), heldLine(willow, false, leadAgents(p as never).includes("willow"))];
    const stalled = ["not taking tickets", "Not taking tickets: Claude stopped picking up tickets; ticket requeued; restart the agent."];
    await readPrompts(p as never, st as never);
    expect(prompts.open.has("p")).toBe(false);
    expect(promptCards(p as never)).toEqual([]);
    expect(says()).toEqual(stalled);

    // The lead passed it on before the window read it once: only reading the agent finds it.
    screen = [{ ...ask, agent: "willow", route: { at: "escalated", doing: "Buy garden.example.", why: "It costs $12.", recommendation: "Say yes." } }];
    await readPrompts(p as never, st as never);
    expect(realPrompts("p").map((x) => x.agent)).toEqual(["willow"]);
    expect(waitingNames(p as never)).toEqual(["willow"]);
    const [card] = promptCards(p as never);
    expect(card.querySelector("h3")!.textContent).toBe("willow is waiting on you");
    expect(card.querySelectorAll(".options button")).toHaveLength(3);
    expect(says()).toEqual(stalled);
  });

  it("leaves no closed card for a prompt the lead had, and one the lead has moves none", async () => {
    const { listsPrompts, prompts, readPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const st = { kitchen_id: "k", agents: ["sous", "willow", "ops"].map((name) => ({ name, role: name === "sous" ? "sous" : "eng", state: "busy", active: null, blocked: { reason: "Claude blocked, needs approval: Bash" } })) };
    const willows = (id: string, at: string) => ({ ...ask, id, agent: "willow", route: { at, doing: "Buy it.", why: "Money.", recommendation: "Yes." } });
    const ops = { ...ask, id: "pops", agent: "ops" };
    const placed = () => promptCards(p as never).map((c) => [c.dataset.ask, c.querySelectorAll("button").length]);
    let up: unknown[] = [willows("p1", "lead")];
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? up : null));
    const read = async (screens: unknown[], times = 1) => {
      up = screens;
      for (let i = 0; i < times; i++) await readPrompts(p as never, st as never);
    };
    await read([willows("p1", "lead")]);
    await read([], 2);
    expect(prompts.closed.has("p")).toBe(false);
    expect(listsPrompts("p")).toBe(false);
    // Read first, but shown last: it goes under the card that is already there.
    await read([willows("p2", "lead"), ops]);
    await read([willows("p2", "escalated"), ops]);
    expect(placed()).toEqual([["pops", 3], ["p2", 3]]);
    // Closed with no answer, its card holds its place while the lead has willow's next one, and gives it up when that one comes to the person.
    await read([ops], 2);
    expect(placed()).toEqual([["pops", 3], ["p2", 0]]);
    await read([ops, willows("p3", "lead")]);
    expect(placed()).toEqual([["pops", 3], ["p2", 0]]);
    await read([ops, willows("p3", "escalated")]);
    expect(placed()).toEqual([["pops", 3], ["p3", 3]]);
  });

  it("counts as an Inbox item answered when it was pressed there", async () => {
    const { prompts, answerPrompt } = await import("../agentPrompts");
    const { onUsed } = await import("../called");
    const counted: string[] = [];
    onUsed((f) => counted.push(f));
    for (const [inbox, answer, total] of [[false, "pressed", 0], [true, "gone", 0], [true, "pressed", 1]] as const) {
      app.inboxShown.mockReturnValue(inbox);
      prompts.open.set("p", [ask]);
      app.call.mockImplementation(async () => answer);
      await answerPrompt(p as never, ask as never, 1);
      expect(counted, `${inbox} ${answer}`).toHaveLength(total);
    }
    app.inboxShown.mockReturnValue(false);
    onUsed(null);
  });

  it("keeps a prompt the lead has out of its agent's live view, and shows one the lead escalates there in the lead's words", async () => {
    const { prompts } = await import("../agentPrompts");
    const { livePrompts, livePromptsKey } = await import("./promptCard");
    app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }, { name: "willow", role: "eng", state: "busy", active: "t1" }] });
    prompts.open.set("p", [{ ...ask, agent: "willow", route: { at: "lead" } }]);
    expect(livePrompts(p as never, "willow")).toEqual([]);
    const held = livePromptsKey(p as never, "willow", "willow");
    prompts.open.set("p", [{ ...ask, agent: "willow", route: { at: "escalated", doing: "Buy garden.example.", why: "It costs $12.", recommendation: "Say yes." } }]);
    const escalated = livePromptsKey(p as never, "willow", "willow");
    expect(escalated).not.toBe(held);
    const [card] = livePrompts(p as never, "willow");
    expect(card.className).toBe("live-prompt");
    expect(card.querySelector(".recommends")!.textContent).toBe("Concierge recommends: Say yes.");
    expect(card.querySelectorAll(".options button")).toHaveLength(3);
    // The card names the lead, so a new name for it draws the card again.
    const renamed = { ...p, chief: "Ada" };
    expect(livePromptsKey(renamed as never, "willow", "willow")).not.toBe(escalated);
    expect(livePrompts(renamed as never, "willow")[0].querySelector(".recommends")!.textContent).toBe("Ada recommends: Say yes.");
  });

  it("presses the chosen number for that prompt once, then drops the card", async () => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    prompts.open.set("p", [ask]);
    let answer: (v: unknown) => void = () => {};
    app.call.mockImplementation(() => new Promise((r) => (answer = r)));
    const buttons = [...promptCards(p as never)[0].querySelectorAll("button")];
    buttons[1].click();
    buttons[1].click();
    expect(app.call).toHaveBeenCalledTimes(1);
    expect(app.call).toHaveBeenCalledWith("agent_answer", { id: "p", cook: "sous", ask: "pabc", option: 2 });
    expect(promptCards(p as never)[0].querySelector("button")!.disabled).toBe(true);
    answer("pressed");
    await settle();
    expect(promptCards(p as never).map((e) => [e.className, e.textContent])).toEqual([["prompt-note", "Pressed \u201cYes, and don't ask again\u201d on Concierge's terminal."]]);
  });

  it("shows a multi-select question with no options, says why, and offers the live view", async () => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    prompts.open.set("p", [{ ...ask, question: "Which colours do you like?", options: undefined, multi_select: true }]);
    const [card] = promptCards(p as never);
    expect(card.textContent).toContain("This question takes several answers");
    expect(card.textContent).not.toContain("off the agent's screen");
    expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Open live view"]);
  });

  it("shows a cut-off prompt with no options, and opens the agent's live view instead", async () => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const { liveCook, closeLive } = await import("./liveView");
    prompts.open.set("p", [{ ...ask, options: undefined }]);
    const [card] = promptCards(p as never);
    expect(card.querySelector(".about")!.textContent).toContain("git push origin main");
    expect(card.textContent).toContain("The start of this prompt is off the agent's screen");
    expect(card.querySelector(".source")!.textContent).toBe("Asked on Concierge's terminal.");
    const buttons = [...card.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Open live view"]);
    buttons[0].click();
    expect(liveCook()).toEqual({ project: "p", cook: "sous" });
    buttons[0].click();
    expect(liveCook()).toEqual({ project: "p", cook: "sous" });
    expect(app.call).not.toHaveBeenCalledWith("agent_answer", expect.anything());
    closeLive();
  });

  it("closes the card, with why as its detail, when the prompt had already gone, and never shows to a guest", async () => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    prompts.open.set("p", [ask]);
    app.call.mockImplementation(async () => "gone");
    promptCards(p as never)[0].querySelector("button")!.click();
    await settle();
    const shown = promptCards(p as never);
    expect(shown.map((e) => e.className)).toEqual(["agent-prompt closed"]);
    expect(shown[0].textContent).not.toContain("Nothing was pressed");
    expect(shown[0].title).toBe("Nothing was pressed: Concierge's question had changed or left its screen before the answer reached it.");
    prompts.open.set("p", [ask]);
    app.state.role = "guest";
    expect(promptCards(p as never)).toEqual([]);
  });

  it("names the agent, never a line of its earlier output, when a press finds the prompt gone", async () => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const update = {
      id: "pupd", project: "p", agent: "sous",
      question: "Release notes:\nhttps://github.com/openai/codex/releases/latest",
      // As asks.rs's EDIT fixture shows, a real prompt's subject can start with output above its box.
      subject: "⏺ Updated the release notes for the room.\nUpdate available · 0.177.4 → 0.179.0\nRelease notes:\nhttps://github.com/openai/codex/releases/latest",
      options: ["Update now", "Skip", "Skip until next version"],
    };
    prompts.open.set("p", [update]);
    const [card] = promptCards(p as never);
    expect(card.querySelector(".source")!.textContent).toBe("Asked on Concierge's terminal. Pick an answer here and Yoke presses it there.");
    app.call.mockImplementation(async () => "gone");
    card.querySelectorAll("button")[1].click();
    await settle();
    expect(promptCards(p as never).map((e) => e.title)).toEqual([
      "Nothing was pressed: Concierge's question had changed or left its screen before the answer reached it.",
    ]);
  });

  it("names the agent when the press itself finds the question changed or gone", async () => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    prompts.open.set("p", [ask]);
    app.call.mockImplementation(async () => {
      throw { kind: "failed", message: "command failed: kitchen press: expected text not found" };
    });
    promptCards(p as never)[0].querySelector("button")!.click();
    await settle();
    expect(promptCards(p as never).map((e) => e.title).at(-1)).toBe(
      "Nothing was pressed: Concierge's question had changed or left its screen before the answer reached it.",
    );
  });

  it("clears the card once two reads in a row find the agent no longer held", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    prompts.open.set("p", [ask]);
    const idle = { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }] };
    await readPrompts(p as never, idle as never);
    expect(prompts.open.get("p")).toEqual([ask]);
    await readPrompts(p as never, idle as never);
    expect(app.call).not.toHaveBeenCalled();
    expect(prompts.open.has("p")).toBe(false);
  });

  it("stays up through every read that still shows it, then stays in place with its question, no buttons and no claim that it was answered", async () => {
    const { prompts, readPrompts, listsPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    expect(listsPrompts("p")).toBe(false);
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask] : null));
    for (let i = 0; i < 3; i++) await readPrompts(p as never, busySous as never);
    expect(promptCards(p as never).map((c) => c.querySelector("h3")?.textContent)).toEqual(["Concierge is waiting on you"]);
    app.call.mockImplementation(async () => []);
    await readPrompts(p as never, busySous as never);
    // One read without it may have caught a redraw.
    expect(prompts.open.get("p")).toEqual([ask]);
    expect(prompts.note.has("p")).toBe(false);
    await readPrompts(p as never, busySous as never);
    expect(prompts.open.has("p")).toBe(false);
    expect(listsPrompts("p")).toBe(true);
    for (let draw = 0; draw < 2; draw++) {
      const cards = promptCards(p as never);
      expect(cards).toHaveLength(1);
      expect(cards[0].querySelector('[role="status"]')!.textContent).toBe("Concierge stopped asking.");
      expect(cards[0].querySelector(".about")!.textContent).toBe("Bash command\ngit push origin main");
      expect(cards[0].querySelector(".question")!.textContent).toBe("Do you want to proceed?");
      expect(cards[0].querySelectorAll("button")).toHaveLength(0);
      // The source line is there for its height alone; dev/closedPromptPlace.check.mjs sees that it's hidden.
      cards[0].querySelector(".source")!.remove();
      expect(cards[0].textContent).not.toMatch(/answer|waiting/i);
    }
    expect(prompts.note.has("p")).toBe(false);
  });

  it("keeps the card when a read misses it once and the next shows it again", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask] : null));
    await readPrompts(p as never, busySous as never);
    app.call.mockImplementation(async () => []);
    await readPrompts(p as never, busySous as never);
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask] : null));
    await readPrompts(p as never, busySous as never);
    app.call.mockImplementation(async () => []);
    await readPrompts(p as never, busySous as never);
    expect(prompts.open.get("p")).toEqual([ask]);
    expect(prompts.note.has("p")).toBe(false);
  });

  it("keeps a closed card when the prompt left standing comes back in another place", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    const other = { ...ask, id: "pother", agent: "ops" };
    const third = { ...ask, id: "pthird", agent: "app" };
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask, other, third] : null));
    await readPrompts(p as never, busySous as never);
    // ask is missed once, then twice: it closes.
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [other, third] : null));
    await readPrompts(p as never, busySous as never);
    await readPrompts(p as never, busySous as never);
    expect(prompts.closed.get("p")).toEqual([ask]);
    // other is missed once and kept: the set is unchanged.
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [third] : null));
    await readPrompts(p as never, busySous as never);
    expect(prompts.open.get("p")?.map((x) => x.id).sort()).toEqual(["pother", "pthird"]);
    expect(prompts.closed.get("p")).toEqual([ask]);
    // Missed again, other closes too, and each closed card stays its own.
    await readPrompts(p as never, busySous as never);
    expect(prompts.closed.get("p")).toEqual([ask, other]);
  });

  it("keeps each card's place as others are missed and close", async () => {
    const { readPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const other = { ...ask, id: "pother", agent: "ops" };
    const placed = (cards: HTMLElement[]) => cards.map((c) => [c.dataset.ask, c.querySelectorAll("button").length]);
    let screens = [ask, other];
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? screens : null));
    await readPrompts(p as never, busySous as never);
    expect(placed(promptCards(p as never))).toEqual([["pabc", 3], ["pother", 3]]);
    // A read that lists them the other way round moves nothing.
    screens = [other, ask];
    await readPrompts(p as never, busySous as never);
    expect(placed(promptCards(p as never))).toEqual([["pabc", 3], ["pother", 3]]);
    screens = [other];
    await readPrompts(p as never, busySous as never);
    expect(placed(promptCards(p as never))).toEqual([["pabc", 3], ["pother", 3]]);
    await readPrompts(p as never, busySous as never);
    expect(placed(promptCards(p as never))).toEqual([["pabc", 0], ["pother", 3]]);
    app.state.role = "guest";
    expect(promptCards(p as never)).toEqual([]);
  });

  it("gives its closed card's place to what that agent asks next, the same question included", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    for (const next of [ask, { ...ask, id: "pnext", question: "Overwrite it?" }]) {
      prompts.closed.clear();
      prompts.open.set("p", [ask]);
      app.call.mockImplementation(async () => []);
      await readPrompts(p as never, busySous as never);
      await readPrompts(p as never, busySous as never);
      expect(prompts.closed.get("p")).toEqual([ask]);
      app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [next] : null));
      await readPrompts(p as never, busySous as never);
      const cards = promptCards(p as never);
      expect(cards.map((c) => [c.querySelector(".question")!.textContent, c.querySelectorAll("button").length])).toEqual([[next.question, 3]]);
    }
  });

  it("puts an agent's next question where its last one was, above the other agents' cards", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const other = { ...ask, id: "pother", agent: "ops" };
    const next = { ...ask, id: "pnext" };
    const placed = () => promptCards(p as never).map((c) => [c.dataset.ask, c.querySelectorAll("button").length]);
    let screens = [ask, other];
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? screens : null));
    // Straight from one question to the next: its one screen asks only the new one.
    await readPrompts(p as never, busySous as never);
    screens = [other, next];
    await readPrompts(p as never, busySous as never);
    expect(placed()).toEqual([["pnext", 3], ["pother", 3]]);
    // After the last one closed on its own.
    screens = [other];
    await readPrompts(p as never, busySous as never);
    await readPrompts(p as never, busySous as never);
    expect(placed()).toEqual([["pnext", 0], ["pother", 3]]);
    screens = [other, ask];
    await readPrompts(p as never, busySous as never);
    expect(placed()).toEqual([["pabc", 3], ["pother", 3]]);
    expect([...prompts.order.keys()].sort()).toEqual(["pabc", "pother"]);
  });

  it("closes with no card of its own when that agent already asks something else", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    prompts.open.set("p", [ask]);
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [{ ...ask, id: "pnext" }] : null));
    await readPrompts(p as never, busySous as never);
    expect(prompts.open.get("p")?.map((x) => x.id)).toEqual(["pnext"]);
    expect(prompts.closed.has("p")).toBe(false);
  });

  it("takes a closed card away after a minute, each on its own time", async () => {
    vi.useFakeTimers();
    try {
      const { prompts, readPrompts } = await import("../agentPrompts");
      const other = { ...ask, id: "pother", agent: "ops" };
      prompts.open.set("p", [ask, other]);
      app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [other] : null));
      await readPrompts(p as never, busySous as never);
      await readPrompts(p as never, busySous as never);
      await vi.advanceTimersByTimeAsync(40_000);
      app.call.mockImplementation(async () => []);
      await readPrompts(p as never, busySous as never);
      await readPrompts(p as never, busySous as never);
      expect(prompts.closed.get("p")).toEqual([ask, other]);
      await vi.advanceTimersByTimeAsync(19_000);
      expect(prompts.closed.get("p")).toEqual([ask, other]);
      app.render.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(prompts.closed.get("p")).toEqual([other]);
      expect(app.render).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(prompts.closed.has("p")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets a miss once the prompt is answered from here", async () => {
    const { prompts, readPrompts, answerPrompt } = await import("../agentPrompts");
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask] : "pressed"));
    await readPrompts(p as never, busySous as never);
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [] : "pressed"));
    await readPrompts(p as never, busySous as never);
    expect(prompts.missed.has(ask.id)).toBe(true);
    await answerPrompt(p as never, ask, 1);
    await readPrompts(p as never, busySous as never);
    expect(prompts.missed.size).toBe(0);
  });

  it("leaves no closed card for a prompt answered from here", async () => {
    const { prompts, readPrompts, answerPrompt } = await import("../agentPrompts");
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask] : "pressed"));
    await readPrompts(p as never, busySous as never);
    await answerPrompt(p as never, ask, 1);
    app.call.mockImplementation(async () => []);
    await readPrompts(p as never, busySous as never);
    await readPrompts(p as never, busySous as never);
    expect(prompts.closed.has("p")).toBe(false);
    expect(prompts.note.has("p")).toBe(false);
  });
});

describe("an agent whose screen can't be read", () => {
  const bea = { ...ask, id: "pbea", agent: "bea" };
  const tip = { ...ask, id: "ptip", agent: "cy", optional: true };
  const held = (name: string) => ({ name, role: "eng", state: "busy", active: "t", blocked: { reason: "needs approval: Bash" } });
  const all = { kitchen_id: "k", agents: [...busySous.agents, held("bea"), held("cy")] };
  const read = (prompts: unknown[], unread: string[]) => app.call.mockImplementation(async () => ({ prompts, unread }));

  it("keeps its real prompt with no note, drops its tip at once, and still closes one that left a readable screen", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    const shown = () => prompts.open.get("p")?.map((x) => x.id);
    read([ask, bea, tip], []);
    await readPrompts(p as never, all as never);
    read([], ["sous", "cy"]);
    await readPrompts(p as never, all as never);
    expect(shown()).toEqual(["pabc", "pbea"]);
    await readPrompts(p as never, all as never);
    expect(shown()).toEqual(["pabc"]);
    expect(prompts.closed.get("p")).toEqual([bea]);
    for (let i = 0; i < 5; i++) await readPrompts(p as never, all as never);
    expect(shown()).toEqual(["pabc"]);
    expect(prompts.closed.get("p")).toEqual([bea]);
    // Readable again and gone: two misses close it, none of them from before.
    read([], []);
    await readPrompts(p as never, all as never);
    expect(shown()).toEqual(["pabc"]);
    await readPrompts(p as never, all as never);
    expect(shown()).toBeUndefined();
  });

  it("closes its prompt after two reads once the swarm no longer lists it", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    prompts.open.set("p", [bea]);
    read([], ["sous", "bea", "cy"]);
    await readPrompts(p as never, all as never);
    const left = { kitchen_id: "k", agents: [...busySous.agents] };
    read([], ["sous"]);
    await readPrompts(p as never, left as never);
    expect(prompts.open.get("p")).toEqual([bea]);
    await readPrompts(p as never, left as never);
    expect(prompts.open.has("p")).toBe(false);
  });

  it("doesn't count as having seen an answered prompt go", async () => {
    const { prompts, readPrompts, answerPrompt } = await import("../agentPrompts");
    prompts.open.set("p", [ask]);
    app.call.mockImplementation(async () => "pressed");
    await answerPrompt(p as never, ask, 1);
    read([], ["sous"]);
    await readPrompts(p as never, busySous as never);
    // The screen still shows the old prompt: it was never seen gone, so it stays hidden.
    read([ask], []);
    await readPrompts(p as never, busySous as never);
    expect(prompts.open.has("p")).toBe(false);
  });
});

describe("an optional offer on an agent's screen", () => {
  const offer = {
    id: "poffer",
    project: "p",
    agent: "sous",
    question: "Auto mode works better when it knows your environment. Takes about a minute.",
    subject: "Teach auto mode about your environment?\nAuto mode works better when it knows your environment. Takes about a minute.",
    options: ["Yes", "Not now", "Don't show again"],
    optional: true,
  };

  it("is a quiet note, not a waiting-on-you card, and nobody counts as waiting", async () => {
    const { readPrompts, tipAgents, waitingAgents } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [offer] : null));
    await readPrompts(p as never, busySous as never);
    const [card] = promptCards(p as never);
    expect(card.querySelector("h3")).toBeNull();
    expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Not now"]);
    expect(card.querySelector(".offer")!.textContent).toBe("Concierge's terminal shows an optional tip: \u201cTeach auto mode about your environment?\u201d Press Not now to dismiss it.");
    expect(waitingAgents(p as never)).toEqual([]);
    expect(tipAgents(p as never)).toEqual(["sous"]);
  });

  it("presses the tip's own Not now once, then drops the note", async () => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    prompts.open.set("p", [offer]);
    let answer: (v: unknown) => void = () => {};
    app.call.mockImplementation(() => new Promise((r) => (answer = r)));
    const dismiss = promptCards(p as never)[0].querySelector("button")!;
    dismiss.click();
    dismiss.click();
    expect(app.call).toHaveBeenCalledTimes(1);
    expect(app.call).toHaveBeenCalledWith("agent_answer", { id: "p", cook: "sous", ask: "poffer", option: 2 });
    expect(promptCards(p as never)[0].querySelector("button")!.disabled).toBe(true);
    answer("pressed");
    await settle();
    expect(promptCards(p as never).map((e) => e.textContent)).toEqual(["Pressed \u201cNot now\u201d on Concierge's terminal."]);
  });

  it("falls back to Don't show again, and offers nothing to press without a way out", async () => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    prompts.open.set("p", [{ ...offer, options: ["Yes", "Don\u2019t show again"] }]);
    expect([...promptCards(p as never)[0].querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Don\u2019t show again"]);
    prompts.open.set("p", [{ ...offer, options: ["Yes"] }]);
    const [card] = promptCards(p as never);
    expect(card.querySelectorAll("button").length).toBe(0);
    expect(card.textContent).toBe("Concierge's terminal shows an optional tip: \u201cTeach auto mode about your environment?\u201d");
  });

  it("leaves a tip-only agent out of tipAgents once a real prompt holds it too", async () => {
    const { prompts, tipAgents, waitingAgents } = await import("../agentPrompts");
    prompts.open.set("p", [offer, { ...ask, id: "preal" }]);
    expect(waitingAgents(p as never)).toEqual(["sous"]);
    expect(tipAgents(p as never)).toEqual([]);
  });

  it("closes without a card or a note", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [offer] : null));
    await readPrompts(p as never, busySous as never);
    app.call.mockImplementation(async () => []);
    await readPrompts(p as never, busySous as never);
    await readPrompts(p as never, busySous as never);
    expect(prompts.closed.has("p")).toBe(false);
    expect(prompts.note.has("p")).toBe(false);
  });
});

describe("reads racing answers", () => {
  it("drops a read that started before an answer, so an answered card doesn't come back", async () => {
    const { prompts, readPrompts, answerPrompt } = await import("../agentPrompts");
    prompts.open.set("p", [ask]);
    let late: (v: unknown) => void = () => {};
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? new Promise((r) => (late = r)) : "pressed"));
    const reading = readPrompts(p as never, busySous as never);
    await answerPrompt(p as never, ask, 1);
    expect(prompts.open.has("p")).toBe(false);
    late([ask]);
    await reading;
    expect(prompts.open.has("p")).toBe(false);
  });

  it("starts no second read for a project while one is out, and clears an old note when the prompts change", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    prompts.note.set("p", "That question was already answered or changed, so nothing was pressed.");
    let done: (v: unknown) => void = () => {};
    app.call.mockImplementation(() => new Promise((r) => (done = r)));
    const first = readPrompts(p as never, busySous as never);
    await readPrompts(p as never, busySous as never);
    expect(app.call).toHaveBeenCalledTimes(1);
    done([ask]);
    await first;
    expect(prompts.open.get("p")).toEqual([ask]);
    expect(prompts.note.has("p")).toBe(false);
  });
});

describe("a prompt just answered", () => {
  it("stays hidden while the agent's screen catches up, then may show again", async () => {
    const { prompts, readPrompts, answerPrompt, ANSWERED_MS } = await import("../agentPrompts");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      prompts.open.set("p", [ask]);
      app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask] : "pressed"));
      await answerPrompt(p as never, ask, 1);
      await readPrompts(p as never, busySous as never);
      expect(prompts.open.has("p")).toBe(false);
      vi.setSystemTime(Date.now() + ANSWERED_MS + 1);
      await readPrompts(p as never, busySous as never);
      expect(prompts.open.get("p")).toEqual([ask]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("holds per project", () => {
  it("another project's read leaves this project's hold alone", async () => {
    const { prompts, readPrompts, answerPrompt } = await import("../agentPrompts");
    prompts.open.set("p", [ask]);
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask] : "pressed"));
    await answerPrompt(p as never, ask, 1);
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [] : null));
    await readPrompts({ ...p, id: "q" } as never, busySous as never);
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [ask] : null));
    await readPrompts(p as never, busySous as never);
    expect(prompts.open.has("p")).toBe(false);
  });
});

describe("a prompt asked again", () => {
  it("shows once a read has seen it gone, even inside the hold", async () => {
    const { prompts, readPrompts, answerPrompt } = await import("../agentPrompts");
    prompts.open.set("p", [ask]);
    let screen: unknown[] = [];
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? screen : "pressed"));
    await answerPrompt(p as never, ask, 1);
    await readPrompts(p as never, busySous as never);
    screen = [ask];
    await readPrompts(p as never, busySous as never);
    expect(prompts.open.get("p")).toEqual([ask]);
  });
});

it("prepares the selected route before opening a prompt live view", async () => {
  const { prompts } = await import("../agentPrompts"), { promptCards } = await import("./promptCard"), { liveCook, closeLive } = await import("./liveView");
  const target = { ...p, id: "q" };
  prompts.open.set("q", [{ ...ask, project: "q", options: undefined }]);
  const before = vi.fn(() => { app.state.selected = "q"; app.setView("chat"); });
  promptCards(target as never, before)[0].querySelector<HTMLButtonElement>("button")!.click();
  expect(before).toHaveBeenCalledOnce();
  expect(liveCook()).toEqual({ project: "q", cook: "sous" }); closeLive();
});

describe("a press that finds its prompt gone", () => {
  const next = { ...ask, id: "pnext", question: "Do you want to make this edit?", options: ["Yes", "No"] };
  const missed = "Nothing was pressed: Concierge's question had changed or left its screen before the answer reached it.";

  /** Every agent_answer ends as `answer` says; the screens show `screen`. */
  const world = (answer: () => unknown, screen: unknown[]) => app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? screen : answer()));
  const answers = () => app.call.mock.calls.filter((c) => c[0] === "agent_answer");

  it.each([["late first", true], ["late last", false]])("still says what another agent's answer pressed (%s)", async (_when, lateFirst) => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const bea = { ...ask, id: "pbea", agent: "bea" };
    prompts.open.set("p", [ask, bea]);
    const settleOf = new Map<string, (v: unknown) => void>();
    app.call.mockImplementation((async (cmd: string, args: { ask: string }) => (cmd === "agent_prompts" ? [] : new Promise((r) => settleOf.set(args.ask, r)))) as never);
    for (const card of promptCards(p as never)) card.querySelector("button")!.click();
    for (const [id, how] of lateFirst ? [["pabc", "gone"], ["pbea", "pressed"]] : [["pbea", "pressed"], ["pabc", "gone"]]) {
      settleOf.get(id)!(how);
      await settle();
    }
    const shown = promptCards(p as never);
    expect(shown.find((e) => e.dataset.ask === "pabc")!.title).toBe(missed);
    expect(shown.at(-1)!.textContent).toBe("Pressed \u201cYes\u201d on bea's terminal.");
  });

  it("marks only its own agent's card, and a press that failed for another reason after it is still said", async () => {
    const { prompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const bea = { ...ask, id: "pbea", agent: "bea" };
    prompts.open.set("p", [ask, bea]);
    world(() => "gone", [bea]);
    const cardOf = (id: string) => promptCards(p as never).find((e) => e.dataset.ask === id)!;
    cardOf("pabc").querySelector("button")!.click();
    await settle();
    expect([promptCards(p as never).length, cardOf("pabc").title, cardOf("pbea").title]).toEqual([2, missed, ""]);
    world(() => { throw { kind: "timeout", message: "timed out" }; }, [bea]);
    cardOf("pbea").querySelector("button")!.click();
    await settle();
    const shown = promptCards(p as never);
    expect(shown.at(-1)!.textContent).toBe("The answer may have gone through. Check bea before answering again.");
    expect(shown.map((e) => e.title).filter(Boolean)).toEqual([]);
  });

  it.each([
    ["before the press", () => "gone"],
    ["at the press", () => { throw { kind: "failed", message: "command failed: kitchen press: expected text not found" }; }],
  ])("puts up what the screen asks now, with that nothing was pressed as its detail, and presses nothing there (%s)", async (_when, answer) => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    prompts.open.set("p", [ask]);
    world(answer, [next]);
    promptCards(p as never)[0].querySelector("button")!.click();
    await settle();
    expect(prompts.open.get("p")!.map((x) => x.id)).toEqual(["pnext"]);
    const shown = promptCards(p as never);
    expect(shown.map((e) => [e.querySelector(".question")?.textContent, e.title])).toEqual([["Do you want to make this edit?", missed]]);
    expect(answers().length).toBe(1);
    // The note stays until the prompts change again.
    await readPrompts(p as never, busySous as never);
    expect(prompts.note.get("p")).toBe(missed);
    world(answer, []);
    await readPrompts(p as never, busySous as never);
    await readPrompts(p as never, busySous as never);
    expect(prompts.note.has("p")).toBe(false);
    expect(prompts.closed.get("p")!.map((x) => x.id)).toEqual(["pnext"]);
  });

  it.each([
    ["before the press", () => "gone"],
    ["at the press", () => { throw { kind: "failed", message: "kitchen press: expected text not found" }; }],
  ])("closes the card in its place, where the Inbox keeps showing it with the note as its detail, when that agent asks nothing more (%s)", async (_when, answer) => {
    const { prompts, readPrompts, listsPrompts, realPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    prompts.open.set("p", [ask]);
    world(answer, []);
    promptCards(p as never)[0].querySelector("button")!.click();
    await settle();
    await readPrompts(p as never, busySous as never);
    expect(realPrompts("p")).toEqual([]);
    expect(listsPrompts("p")).toBe(true);
    const [card, ...rest] = promptCards(p as never);
    expect([card.className, card.querySelectorAll("button").length, card.title, rest.length]).toEqual(["agent-prompt closed", 0, missed, 0]);
  });

  it.each([
    ["before the press", () => "gone"],
    ["at the press", () => { throw { kind: "failed", message: "kitchen press: expected text not found" }; }],
  ])("puts that agent's next question where the gone one was, above another agent's, even a read later (%s)", async (_when, answer) => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const bea = { ...ask, id: "pbea", agent: "bea" };
    const shown = () => promptCards(p as never).map((e) => e.dataset.ask).filter(Boolean);
    for (const between of [false, true]) {
      prompts.open.clear();
      prompts.order.clear();
      world(answer, [ask, bea]);
      await readPrompts(p as never, busySous as never);
      expect(shown()).toEqual(["pabc", "pbea"]);
      world(answer, between ? [bea] : [bea, next]);
      promptCards(p as never)[0].querySelector("button")!.click();
      await settle();
      if (between) {
        expect(shown()).toEqual(["pabc", "pbea"]);
        world(answer, [bea, next]);
        await readPrompts(p as never, busySous as never);
      }
      expect(shown()).toEqual(["pnext", "pbea"]);
    }
  });

  it.each([
    ["gone before the press", (r: (v: unknown) => void) => r("gone")],
    ["gone at the press", (_: unknown, no: (e: unknown) => void) => no({ kind: "failed", message: "kitchen press: expected text not found" })],
    ["pressed", (r: (v: unknown) => void) => r("pressed")],
  ])("keeps that place too when reads bring the next question while the answer is on its way (%s)", async (_how, end) => {
    const { prompts, readPrompts, answerPrompt } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    const bea = { ...ask, id: "pbea", agent: "bea" };
    const shown = () => promptCards(p as never).map((e) => e.dataset.ask).filter(Boolean);
    for (const screens of [[[bea, next]], [[bea], [bea, next]]]) {
      prompts.open.clear();
      prompts.order.clear();
      prompts.answered.clear();
      let finish = () => {};
      const sent = new Promise((r, no) => (finish = () => end(r, no)));
      let screen: unknown[] = [ask, bea];
      app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? screen : sent));
      await readPrompts(p as never, busySous as never);
      const answered = answerPrompt(p as never, ask, 1);
      for (screen of screens) {
        await readPrompts(p as never, busySous as never);
        // Its card holds its place until the press comes back or that agent asks something else.
        expect(shown()).toEqual([screen.includes(next) ? "pnext" : "pabc", "pbea"]);
      }
      expect(shown()).toEqual(["pnext", "pbea"]);
      expect(prompts.closed.has("p")).toBe(false);
      finish();
      await answered;
      await settle();
      expect(shown()).toEqual(["pnext", "pbea"]);
    }
  });

  it("waits for a read still out, which it makes stale, then reads again", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    const { promptCards } = await import("./promptCard");
    prompts.open.set("p", [ask]);
    const reads: ((v: unknown) => void)[] = [];
    app.call.mockImplementation((cmd) => (cmd === "agent_prompts" ? new Promise((r) => reads.push(r)) : Promise.resolve("gone")));
    const old = readPrompts(p as never, busySous as never);
    promptCards(p as never)[0].querySelector("button")!.click();
    await settle();
    expect(reads.length).toBe(1);
    reads[0]([ask]);
    await old;
    await settle();
    expect(prompts.open.has("p")).toBe(false);
    expect(reads.length).toBe(2);
    reads[1]([next]);
    await settle();
    expect(prompts.open.get("p")!.map((x) => x.id)).toEqual(["pnext"]);
  });

  it("keeps the note when the next status read, not its own, brings the new prompt", async () => {
    const { prompts, readPrompts, answerPrompt } = await import("../agentPrompts");
    prompts.open.set("p", [ask]);
    world(() => "gone", [next]);
    // The status read starts as the answer comes back, ahead of the re-read.
    app.render.mockImplementation(() => { if (prompts.note.has("p")) { app.render.mockReset(); void readPrompts(p as never, busySous as never); } });
    await answerPrompt(p as never, ask, 1);
    await settle();
    expect(prompts.open.get("p")!.map((x) => x.id)).toEqual(["pnext"]);
    expect(prompts.note.get("p")).toBe(missed);
  });

  it.each([
    ["before the press", () => "gone"],
    ["at the press", () => { throw { kind: "failed", message: "kitchen press: expected text not found" }; }],
  ])("keeps the note through a read that catches the screen between prompts, but not for a much later one (%s)", async (_when, answer) => {
    const { prompts, readPrompts, answerPrompt, ANSWERED_MS } = await import("../agentPrompts");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const [wait, note] of [[1000, missed], [ANSWERED_MS + 1, undefined]] as const) {
        prompts.open.set("p", [ask]);
        world(answer, []);
        await answerPrompt(p as never, ask, 1);
        await settle();
        expect(prompts.note.get("p")).toBe(missed);
        vi.setSystemTime(Date.now() + wait);
        world(answer, [next]);
        await readPrompts(p as never, busySous as never);
        expect(prompts.open.get("p")!.map((x) => x.id)).toEqual(["pnext"]);
        expect(prompts.note.get("p")).toBe(note);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a read that was out when a press failed, so the old card doesn't come back beside the new one", async () => {
    const { prompts, readPrompts, answerPrompt } = await import("../agentPrompts");
    prompts.open.set("p", [ask]);
    const reads: ((v: unknown) => void)[] = [];
    let fail: (e: unknown) => void = () => {};
    app.call.mockImplementation((cmd) => new Promise((r, no) => (cmd === "agent_prompts" ? reads.push(r) : (fail = no))));
    const pressing = answerPrompt(p as never, ask, 1);
    const old = readPrompts(p as never, busySous as never);
    fail({ kind: "failed", message: "kitchen press: expected text not found" });
    await pressing;
    reads[0]([ask]);
    await old;
    await settle();
    reads[1]([next]);
    await settle();
    expect(prompts.open.get("p")!.map((x) => x.id)).toEqual(["pnext"]);
    expect(prompts.note.get("p")).toBe(missed);
  });

  it("swaps a prompt answered in the terminal for that agent's next one at once, leaving another agent's its second look", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    prompts.open.set("p", [ask, { ...ask, id: "pbea", agent: "bea" }]);
    world(() => null, [next]);
    await readPrompts(p as never, busySous as never);
    expect(prompts.open.get("p")!.map((x) => x.id)).toEqual(["pnext", "pbea"]);
  });

  it("keeps the note beside the closed cards of other agents whose questions went in the same read or the next", async () => {
    const { prompts, readPrompts } = await import("../agentPrompts");
    const { promptCards, livePrompts } = await import("./promptCard");
    prompts.open.set("p", [ask, { ...ask, id: "pbea", agent: "bea" }, { ...ask, id: "pcee", agent: "cee" }]);
    prompts.missed.add("pbea");
    world(() => "gone", []);
    promptCards(p as never)[0].querySelector("button")!.click();
    await settle();
    expect(prompts.note.get("p")).toBe(missed);
    expect(prompts.closed.get("p")!.map((x) => x.agent)).toEqual(["sous", "bea"]);
    await readPrompts(p as never, busySous as never);
    expect(prompts.note.get("p")).toBe(missed);
    expect(prompts.closed.get("p")!.map((x) => x.agent)).toEqual(["sous", "bea", "cee"]);
    // The note is the Concierge's alone, and a live view's own screen shows that its question went.
    expect(livePrompts(p as never, "sous").map((e) => e.textContent)).toEqual([missed]);
    expect(livePrompts(p as never, "bea")).toEqual([]);
  });
});

it("leaves nothing in the chat when a press on an optional tip comes too late", async () => {
  const { prompts } = await import("../agentPrompts");
  const { promptCards } = await import("./promptCard");
  prompts.open.set("p", [{ ...ask, optional: true, options: ["Yes", "Not now"] } as never]);
  app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [] : "gone"));
  promptCards(p as never)[0].querySelector("button")!.click();
  await settle();
  expect(prompts.closed.has("p")).toBe(false);
  expect(promptCards(p as never).map((e) => e.className)).toEqual([]);
});

it("takes a card that a late press closed away after a minute", async () => {
  const { answerPrompt, listsPrompts, prompts } = await import("../agentPrompts");
  vi.useFakeTimers();
  try {
    prompts.open.set("p", [ask]);
    app.call.mockImplementation(async (cmd) => (cmd === "agent_prompts" ? [] : "gone"));
    await answerPrompt(p as never, ask, 1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(listsPrompts("p")).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(listsPrompts("p")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("stops saying what was pressed after a moment", async () => {
  const { prompts, answerPrompt, ANSWERED_MS } = await import("../agentPrompts");
  vi.useFakeTimers();
  try {
    prompts.open.set("p", [ask]);
    app.call.mockImplementation(async () => "pressed");
    await answerPrompt(p as never, ask, 1);
    vi.advanceTimersByTime(ANSWERED_MS - 1);
    expect(prompts.pressed.get("p")?.text).toBe("Pressed \u201cYes\u201d on Concierge's terminal.");
    app.render.mockClear();
    vi.advanceTimersByTime(1);
    expect(prompts.pressed.has("p")).toBe(false);
    expect(app.render).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
