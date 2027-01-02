// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAsk } from "../ownerAgentsLogic";

const p = { id: "r", name: "Garden", folder: "", kitchen: { host: "x", name: "k" } } as never;
const ask = (id: string, over: Partial<AgentAsk> = {}): AgentAsk => ({ id, agent: "finch", text: `@finch ${id}`, name: "Kim", at: 1, waiting: true, ...over });
const view = (room: string, ...agent_asks: AgentAsk[]) => ({ room, agent_asks });
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), inboxShown: vi.fn(() => false), state: { role: "host", projects: [], joined: [] as unknown[] } }));
vi.mock("../app", () => app);
const tell = vi.hoisted(() => vi.fn());
vi.mock("../attention", () => ({ tellAboutRequest: tell }));

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
let answered = deferred<null>();
/** What the backend has by the time it is read again. */
let now: unknown = null;
const calls = () => app.call.mock.calls.filter((c) => c[0] === "guest_answer_agent_ask").map((c) => c[1]);

beforeEach(() => {
  vi.resetModules();
  answered = deferred();
  app.call.mockReset().mockImplementation((cmd: string) => (cmd === "guest_answer_agent_ask" ? answered.promise : Promise.resolve(now)));
  tell.mockReset();
  app.state.joined = [view("s", ask("b1")), view("r", ask("a1"), ask("a2", { waiting: false }), ask("a0", { at: 0 }))];
});
const cards = async () => (await import("./agentAsks")).agentAskCards(p);
const press = (c: HTMLElement, name: string) => [...c.querySelectorAll("button")].find((b) => b.textContent === name)!;
const off = (c: HTMLElement) => [...c.querySelectorAll("button")].map((b) => b.disabled);

describe("a message to one of this person's own agents", () => {
  it("shows with who wrote it, oldest first, only while it waits and only in its own project", async () => {
    const shown = await cards();
    expect(shown.map((c) => [c.querySelector("h3")!.textContent, c.querySelector(".question")!.textContent])).toEqual([
      ["Kim wrote to finch, your agent", "@finch a0"],
      ["Kim wrote to finch, your agent", "@finch a1"],
    ]);
    const { agentAskCards } = await import("./agentAsks");
    expect(agentAskCards({ id: "other" } as never)).toEqual([]);
    expect(agentAskCards({ id: "s" } as never).map((c) => c.querySelector(".question")!.textContent)).toEqual(["@finch b1"]);
  });

  it("names who wrote it as they spell it, on its card and its Inbox row", async () => {
    const { agentAskCards, agentAskRow } = await import("./agentAsks");
    const from = ask("c1", { name: "drodio" });
    app.state.joined = [view("r", from)];
    const [card] = agentAskCards(p);
    expect(card.querySelector("h3")!.textContent).toBe("DROdio wrote to finch, your agent");
    expect(card.outerHTML).not.toContain("drodio");
    expect(agentAskRow(p, from).who).toBe("DROdio → @finch");
  });

  it("draws a picture it carries instead of the picture's code", async () => {
    app.state.joined = [view("r", ask("a1", { text: "Match this\n![Main chat](data:image/png;base64,iVBORw0KGgo=)" }))];
    const [card] = await cards();
    expect(card.querySelector(".question")!.textContent).toBe("Match thisMain chat");
    expect(card.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  for (const [name, yes] of [["Approve", true], ["Deny", false]] as const) {
    it(`${name} goes once, and the card leaves when it is answered`, async () => {
      const [, card] = await cards();
      press(card, name).click();
      press(card, "Approve").click();
      press(card, "Deny").click();
      expect(calls()).toEqual([{ id: "r", ask: "a1", yes }]);
      // Drawn again meanwhile, only its own buttons are off.
      expect((await cards()).map(off)).toEqual([[false, false], [true, true]]);
      now = view("r", ask("a0", { at: 0 }));
      answered.resolve(null);
      await vi.waitFor(async () => expect((await cards()).length).toBe(1));
      expect(app.call).toHaveBeenCalledWith("guest_view", { id: "r" });
      expect(app.state.joined[0]).toEqual(view("s", ask("b1")));
    });
  }

  it("counts as an Inbox item answered only once it went, and only from the Inbox", async () => {
    const { onUsed } = await import("../called");
    const counted: string[] = [];
    onUsed((f) => counted.push(f));
    now = app.state.joined[1];
    const answer = async (inbox: boolean, end: () => void) => {
      app.inboxShown.mockReturnValue(inbox);
      press((await cards())[1], "Deny").click();
      app.inboxShown.mockReturnValue(false);
      end();
      await vi.waitFor(async () => expect((await cards()).map(off)).toEqual([[false, false], [false, false]]));
      answered = deferred();
    };
    await answer(false, () => answered.resolve(null));
    await answer(true, () => answered.reject({ message: "No." }));
    expect(counted).toEqual([]);
    await answer(true, () => answered.resolve(null));
    expect(counted).toEqual(["inbox_item_answered"]);
  });

  it("says why on its card when the answer didn't go, and can be pressed again", async () => {
    now = app.state.joined[1];
    press((await cards())[1], "Approve").click();
    answered.reject({ kind: "failed", message: "Everything is stopped. Resume, then try again." });
    await vi.waitFor(async () => expect((await cards())[1].querySelector("[role=alert]")?.textContent).toBe("Everything is stopped. Resume, then try again."));
    expect((await cards()).map(off)).toEqual([[false, false], [false, false]]);
    expect((await cards())[0].querySelector("[role=alert]")).toBeNull();
    answered = deferred();
    press((await cards())[1], "Approve").click();
    expect(calls()).toHaveLength(2);
    expect((await cards())[1].querySelector("[role=alert]")).toBeNull();
  });

  for (const ends of ["resolve", "reject"] as const) {
    it(`leaves another project's view alone when this one was left meanwhile (${ends})`, async () => {
      press((await cards())[1], "Approve").click();
      const other = [view("s", ask("b1"))];
      app.state.joined = other;
      now = view("r");
      app.render.mockClear();
      if (ends === "resolve") answered.resolve(null);
      else answered.reject({ message: "no" });
      await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
      expect(app.state.joined).toEqual([view("s", ask("b1"))]);
    });
    it(`draws nothing for one its sender took back meanwhile (${ends})`, async () => {
      press((await cards())[1], "Approve").click();
      app.state.joined = [(now = view("r"))];
      app.render.mockClear();
      if (ends === "resolve") answered.resolve(null);
      else answered.reject({ message: "no" });
      await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
      expect(await cards()).toEqual([]);
    });
  }

  it("is told of once when it comes, not one that was there before or is under way", async () => {
    const { tellOfAgentAsks } = await import("./agentAsks");
    const later = Date.now() + 1000;
    const v = view("r", ask("old"), ask("new", { at: later }), ask("running", { at: later, waiting: false })) as never;
    tellOfAgentAsks(v);
    tellOfAgentAsks(v);
    expect(tell.mock.calls).toEqual([["r", "Kim wrote to finch, your agent", true]]);
  });
});
