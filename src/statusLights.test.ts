// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => {
  const state = { projects: [{ id: "p", kitchen: { host: "imac" } }], status: new Map<string, unknown>() };
  return { call: vi.fn(), render: vi.fn(), state, swarmPreparing: () => false, statusWriter: (id: string) => (st: unknown) => state.status.set(id, st) };
});
vi.mock("./app", () => app);
const room = vi.hoisted(() => ({ waitingToJoin: vi.fn((): { name: string; id?: string }[] => []), askingToJoin: vi.fn((): { member: string; name: string }[] => []), joinersUnread: vi.fn((): string[] => []) }));
vi.mock("./room", () => room);

const { BEADS_EVERY, LIGHT_MS, lightBesidesInbox, lightOf, startLights } = await import("./statusLights");
const { prompts, waitingAgents } = await import("./agentPrompts");
const { chat, loadBeadIds, noteBeads } = await import("./chat");
const { redFacts, unreadFacts } = await import("./statusLights");

/** Kitchen status answers from `status`, in turn; beads from `beads`. */
function answer(status: (() => Promise<unknown>)[], beads: () => unknown = () => []) {
  app.call.mockImplementation((async (cmd: string) => (cmd === "beads_list" ? beads() : (status.shift() ?? (() => Promise.reject({ kind: "failed", message: "no answer" })))())) as never);
}
const busy = { kitchen_id: "k", agents: [{ name: "a", role: "eng", state: "busy", active: "t1" }] };

const initial = [...app.state.projects];
afterEach(() => {
  vi.useRealTimers();
  app.state.projects = [...initial];
  app.state.status.clear();
  chat.blocked.clear();
  chat.needsYou.clear();
  chat.inProgress.clear();
  chat.beadClaims.clear();
  prompts.open.clear();
  prompts.note.clear();
  prompts.missed.clear();
});

describe("status lights", () => {
  it("tells one block from the next by its id, start and reason, and two people of one name apart", () => {
    const p = app.state.projects[0] as never;
    const at = (blocked: unknown) => {
      app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "a", role: "eng", state: "blocked", active: null, blocked }] });
      return redFacts(p, false);
    };
    const first = at({ id: "48aa", reason: "Waiting.", reported: false, since: 17 });
    expect(first).toEqual(['agent a ["48aa",17,"Waiting."]']);
    expect(at({ since: 17, reported: true, reason: "Waiting.", id: "48aa" })).toEqual(first);
    expect(at({ id: "51bb", reason: "Waiting.", reported: false, since: 90 })).not.toEqual(first);
    expect(at("Waiting.")).toEqual(['agent a [null,null,"Waiting."]']);
    app.state.status.clear();
    room.askingToJoin.mockReturnValueOnce([{ member: "u1", name: "Alex" }, { member: "u2", name: "Alex" }]);
    expect(redFacts(p, false)).toEqual(["asking u1", "asking u2"]);
  });

  it("says which reasons aren't read: a Mac that doesn't answer hides its agents, a slow one says nothing", () => {
    const p = app.state.projects[0] as never;
    const unread = (st?: unknown, whole = false) => {
      if (st) app.state.status.set("p", st);
      return [...unreadFacts(p, whole)];
    };
    expect(unread()).toEqual(["agent", "unreachable"]);
    expect(unread("loading")).toEqual(["agent", "unreachable"]);
    expect(unread({ kind: "timeout", message: "slow" })).toEqual(["agent", "unreachable"]);
    expect(unread({ kind: "unreachable", message: "no route" })).toEqual(["agent"]);
    expect(unread(busy)).toEqual([]);
    room.joinersUnread.mockReturnValueOnce(["asking"]);
    expect(unread()).toEqual(["asking"]);
    const had = [chat.beadNeedsYou.has("p"), chat.threads.has("p")];
    expect(had).toEqual([false, false]);
    expect(unread(busy, true)).toEqual(["task", "question"]);
    chat.beadNeedsYou.set("p", new Set());
    chat.threads.set("p", []);
    expect(unread(busy, true)).toEqual([]);
    expect(unread({ kind: "failed", message: "no answer" }, true)).toEqual(["agent", "unreachable", "question"]);
    chat.beadNeedsYou.delete("p");
    chat.threads.delete("p");
  });

  it("names each thing that makes a row red, where its words only count them", () => {
    const p = app.state.projects[0] as never;
    const blockedAt = (...names: string[]) => app.state.status.set("p", { kitchen_id: "k", agents: ["a", "b", "c"].map((name) => ({ name, role: "eng", state: names.includes(name) ? "blocked" : "busy", active: null, blocked: names.includes(name) ? { reason: "prompt" } : null })) });
    blockedAt("a");
    const first = redFacts(p, false);
    expect(lightBesidesInbox(p)?.why).toBe("1 agent is blocked");
    blockedAt("b");
    expect(lightBesidesInbox(p)?.why).toBe("1 agent is blocked");
    expect([first, redFacts(p, false)]).toEqual([['agent a [null,null,"prompt"]'], ['agent b [null,null,"prompt"]']]);
    // One at a prompt of its own is listed by that, and one at an optional tip waits on nobody.
    blockedAt("a", "b", "c");
    prompts.open.set("p", [{ id: "x", project: "p", agent: "a", question: "Go on?" }, { id: "y", project: "p", agent: "b", question: "A tip", optional: true }]);
    expect(redFacts(p, false)).toEqual(['agent c [null,null,"prompt"]']);
    // One whose prompt the lead has waits on the lead, so the light isn't red for it.
    blockedAt("a", "b");
    prompts.open.set("p", [{ id: "x", project: "p", agent: "a", question: "Go on?", route: { at: "lead" } } as never]);
    expect(redFacts(p, false)).toEqual(['agent b [null,null,"prompt"]']);
    blockedAt("a");
    expect([redFacts(p, false), lightBesidesInbox(p)?.color]).toEqual([[], "amber"]);
    blockedAt("a", "b", "c");
    prompts.open.set("p", [{ id: "x", project: "p", agent: "a", question: "Go on?" }, { id: "y", project: "p", agent: "b", question: "A tip", optional: true }]);
    // A joined project's row stands for its prompts and tasks too, and work coming or going says nothing.
    chat.beadNeedsYou.set("p", new Set(["t-1"]));
    chat.inProgress.set("p", 4);
    expect(redFacts(p, true)).toEqual(['agent c [null,null,"prompt"]', "prompt a", "task t-1"]);
    chat.beadNeedsYou.delete("p");
    room.waitingToJoin.mockReturnValueOnce([{ name: "Wren", id: "mw" }]);
    app.state.status.set("p", { kind: "unreachable", message: "no route" });
    prompts.open.clear();
    expect(redFacts(p, false)).toEqual(["unreachable imac", "joining mw"]);
    for (const kind of ["timeout", "failed"]) {
      app.state.status.set("p", { kind, message: "no answer" });
      expect(redFacts(p, false)).toEqual([]);
    }
  });

  it("reads nothing of a project the web app can only name, and gives it no light", async () => {
    vi.useFakeTimers();
    app.state.projects = [{ id: "mac", on_mac: true, kitchen: { host: "Dana's Mac" } } as never, ...initial];
    app.call.mockReset();
    answer([async () => busy]);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    const asked = app.call.mock.calls.map(([, args]) => (args as { id?: string } | undefined)?.id);
    expect(asked).toContain("p");
    expect(asked).not.toContain("mac");
    expect(lightOf(app.state.projects[0] as never)).toBeNull();
  });

  it("reads the tasks of a project as soon as it moves off its Mac", async () => {
    const { ensureLights } = await import("./statusLights");
    const p = { id: "moving", on_mac: true, kitchen: { host: "Dana's Mac" } };
    app.state.projects = [p as never];
    app.call.mockReset();
    answer([]);
    const asked = () => app.call.mock.calls.some(([cmd, args]) => cmd === "beads_list" && (args as { id: string }).id === "moving");
    ensureLights();
    expect(asked()).toBe(false);
    p.on_mac = false;
    ensureLights();
    await vi.waitFor(() => expect(asked()).toBe(true));
  });

  it("redraws after a background read only when what it shows changed", async () => {
    vi.useFakeTimers();
    const at = (seconds: number) => ({ kitchen_id: "k", agents: [{ name: "a", role: "eng", state: "busy", active: "t1", active_seconds: seconds }] });
    app.state.status.set("p", at(10));
    const failed = { kind: "failed", message: "kitchen daemon is not running" };
    const reads: unknown[] = [at(25), failed, failed];
    app.call.mockImplementation((async (cmd: string) => {
      if (cmd !== "kitchen_status") return [];
      const next = reads.shift();
      if (next === failed) throw failed;
      return next;
    }) as never);
    app.render.mockClear();
    startLights();
    // The ticket clock moves on every read; the live view keeps its own.
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(app.render).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(app.render).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(app.render).toHaveBeenCalledTimes(1);
  });

  it("surfaces remote failures and turns red when a host stops answering", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "a", role: "eng", state: "busy", active: "t1" }] });
    expect(lightOf(p)?.color).toBe("green");
    answer([() => Promise.reject({ kind: "failed", message: "bd broke" }), () => Promise.reject({ kind: "unreachable", message: "can't reach imac" })]);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(app.state.status.get("p")).toEqual({ kind: "failed", message: "bd broke" });
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)).toEqual({ color: "red", why: "Can't reach imac" });
  });

  it("shows amber while another Mac is only slow to answer, and red once it keeps timing out", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    const slow = () => Promise.reject({ kind: "timeout", message: "imac took too long to answer" });
    answer([slow, () => Promise.resolve(busy), slow, slow, slow]);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)).toEqual({ color: "amber", why: "imac is slow to answer" });
    // An answer in between starts the count again.
    await vi.advanceTimersByTimeAsync(LIGHT_MS * 2);
    expect(lightOf(p)?.color).toBe("amber");
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)?.color).toBe("amber");
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)).toEqual({ color: "red", why: "Can't reach imac" });
  });

  it("stays red for items that need the person while another Mac is only slow to answer", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    chat.needsYou.set("p", 2);
    // A good read first, so the timeout below is the first in a row.
    answer([() => Promise.resolve(busy), () => Promise.reject({ kind: "timeout", message: "imac took too long to answer" })]);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS * 2);
    expect(app.state.status.get("p")).toMatchObject({ kind: "timeout" });
    expect(lightOf(p)).toEqual({ color: "red", why: "2 items need you" });
  });

  it("turns red, by name, while someone waits for the host to let them in", () => {
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    room.waitingToJoin.mockReturnValueOnce([{ name: "Wren Ito" }]);
    expect(lightOf(p)).toEqual({ color: "red", why: "Wren Ito is waiting on you" });
  });

  it("turns red, by name, while someone who asked to join from a shared item waits for an answer", () => {
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    room.askingToJoin.mockReturnValueOnce([{ member: "u1", name: "Lena Fischer" }]);
    expect(lightOf(p)).toEqual({ color: "red", why: "Lena Fischer is waiting on you" });
  });

  it("turns red, by name, in a window with no Inbox while someone's message waits for the Approve of its agent's person", () => {
    const [p, other] = [app.state.projects[0], { id: "first", kitchen: { host: "imac" } }] as never[];
    const ask = { id: "a1", agent: "finch", text: "@finch check the page", name: "Kim Lee", at: 1, waiting: true };
    const joined = (...agent_asks: unknown[]) => [{ room: "first", agent_asks: [] }, { room: "p", agent_asks }];
    app.state.status.set("p", busy);
    app.state.status.set("first", busy);
    try {
      Object.assign(app.state, { role: "guest", joined: joined(ask, { ...ask, id: "a2" }) });
      expect([lightOf(p), lightOf(other)?.color]).toEqual([{ color: "red", why: "Kim Lee is waiting on you" }, "green"]);
      // Approved, it is under way and asks nothing more.
      Object.assign(app.state, { joined: joined({ ...ask, waiting: false }) });
      expect(lightOf(p)?.color).toBe("green");
      // A window that also hosts lists it in its Inbox.
      Object.assign(app.state, { role: "host", joined: joined(ask) });
      expect(lightOf(p)?.color).toBe("green");
    } finally {
      Object.assign(app.state, { role: undefined, joined: undefined });
    }
  });

  it("replaces stale remote agents when their swarm stops answering", async () => {
    vi.useFakeTimers();
    app.state.status.set("p", busy);
    answer([() => Promise.reject({ kind: "failed", message: "kitchen daemon is not running" })]);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(app.state.status.get("p")).toEqual({ kind: "failed", message: "kitchen daemon is not running" });
  });

  it("keeps known permission prompts through a transient remote failure and recovery", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    const { promptCards } = await import("./components/promptCard");
    const ask = { id: "ask", project: "p", agent: "a", question: "Proceed?", options: ["No"] };
    const recovered = { ...busy, agents: [{ ...busy.agents[0], blocked: { reason: "waiting" } }] };
    prompts.open.set("p", [ask]);
    app.state.status.set("p", recovered);
    let reads = 0;
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "kitchen_status") {
        if (++reads === 1) throw { kind: "parse", message: "unexpected status" };
        return recovered;
      }
      return cmd === "agent_prompts" ? { prompts: [ask], unread: [] } : [];
    });
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(waitingAgents(p)).toEqual(["a"]);
    expect(prompts.open.get("p")).toEqual([ask]);
    expect(promptCards(p)[0].textContent).toContain("Proceed?");
    expect(promptCards(p)[0].querySelectorAll("button")).toHaveLength(1);
    expect(app.state.status.get("p")).toEqual({ kind: "parse", message: "unexpected status" });
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(waitingAgents(p)).toEqual(["a"]);
    expect(app.state.status.get("p")).toEqual(recovered);
    // The Inbox lists the prompt itself, so it isn't a second reason there.
    expect([lightOf(p)?.color, lightBesidesInbox(p)?.color]).toEqual(["red", "gray"]);
  });

  it.each([
    // Every peek failed (ssh down or timed out): the call still answers, and names each agent as unread.
    ["every screen is unread", async () => ({ prompts: [], unread: ["a", "b"] })],
    ["the whole call fails", () => Promise.reject({ kind: "failed", message: "no answer" })],
  ])("stops calling a held agent's prompt an optional tip, and keeps a real one, when %s", async (_, unreadable) => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    const held = (name: string) => ({ name, role: "eng", state: "busy", active: "t1", blocked: { reason: "Claude blocked, needs approval: Bash" } });
    const tip = { id: "tip", project: "p", agent: "a", question: "Teach auto mode?", options: ["Yes", "Not now"], optional: true };
    const real = { id: "real", project: "p", agent: "b", question: "Proceed?", options: ["Yes", "No"] };
    let agents = [held("a")];
    let screens: unknown[] | null = [tip];
    app.call.mockImplementation((async (cmd: string) => {
      if (cmd === "kitchen_status") return { kitchen_id: "k", agents };
      // No board here: only the agents decide the light.
      if (cmd !== "agent_prompts") throw { kind: "failed", message: "no board" };
      return screens ? { prompts: screens, unread: [] } : unreadable();
    }) as never);
    const shown = () => prompts.open.get("p")?.map((x) => x.id);
    const atTip = { color: "amber", why: "No agent is working; 1 agent is at an optional tip" };
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)).toEqual(atTip);
    // It may be at a real approval by now: one failed read is enough, and the window redraws.
    screens = null;
    app.render.mockClear();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)).toEqual({ color: "red", why: "1 agent is blocked" });
    expect(app.render).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)).toEqual({ color: "red", why: "1 agent is blocked" });
    expect(app.render).toHaveBeenCalledTimes(1);
    screens = [tip];
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)).toEqual(atTip);
    // A real prompt beside the tip outlasts any number of failed reads.
    agents = [held("a"), held("b")];
    screens = [tip, real];
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(shown()).toEqual(["tip", "real"]);
    screens = null;
    await vi.advanceTimersByTimeAsync(LIGHT_MS * 3);
    expect(shown()).toEqual(["real"]);
    expect(prompts.note.has("p")).toBe(false);
    expect(lightOf(p)).toEqual({ color: "red", why: "1 agent is blocked; b is waiting on you" });
  });

  it("turns amber when the project's board has a task blocked on something else, read every few rounds", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    const blocked = [{ id: "b1", title: "b1", description: "", status: "blocked", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }];
    let beads: unknown[] = [];
    answer(Array.from({ length: 20 }, () => () => Promise.resolve(busy)), () => beads);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)?.color).toBe("green");
    beads = blocked;
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(lightOf(p)).toEqual({ color: "amber", why: "1 task is blocked; 1 agent is working" });
    expect(chat.blocked.get("p")).toBe(1);
    // A board that can no longer be read doesn't keep claiming blocked tasks.
    answer(Array.from({ length: 20 }, () => () => Promise.resolve(busy)), () => Promise.reject({ kind: "failed", message: "bd broke" }));
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect([lightOf(p)?.color, chat.blocked.has("p"), chat.needsYou.has("p"), chat.inProgress.has("p")]).toEqual(["green", false, false, false]);
  });

  it("drops agents' task claims when the board can no longer be read", async () => {
    vi.useFakeTimers();
    app.state.status.set("p", busy);
    const claimed = [{ id: "w", title: "w", description: "", status: "in_progress", issue_type: "task", priority: 2, assignee: "a", labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }];
    let beads: () => unknown = () => claimed;
    answer(Array.from({ length: 40 }, () => () => Promise.resolve(busy)), () => beads());
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(chat.beadClaims.get("p")?.get("a")).toBe("w");
    beads = () => Promise.reject({ kind: "failed", message: "bd broke" });
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(chat.beadClaims.has("p")).toBe(false);
  });

  it("redraws when a failed board read drops only task claims", async () => {
    chat.beadClaims.set("q", new Map([["a", "w"]]));
    answer([], () => Promise.reject({ kind: "failed", message: "bd broke" }));
    app.render.mockClear();
    await loadBeadIds("q");
    expect([chat.beadClaims.has("q"), app.render.mock.calls.length > 0]).toEqual([false, true]);
  });

  it("forgets a board's columns, needs-you flags, marks and priorities when it can no longer be read, but keeps which asks were filed", async () => {
    const bead = { id: "w", title: "w", description: "Yoke msg 01M9P4H7WAK72BYH7DB7A41HPR", status: "open", issue_type: "task", priority: 1, assignee: null, labels: ["needs-you"], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };
    noteBeads("r", [bead] as never);
    expect([chat.beadColumns.get("r")?.has("w"), chat.beadNeedsYou.get("r")?.has("w"), chat.beadMarks.get("r")?.has("w"), chat.beadPriority.get("r")?.get("w"), chat.filedFor.get("r")?.get("01M9P4H7WAK72BYH7DB7A41HPR")]).toEqual([true, true, true, 1, ["w"]]);
    answer([], () => Promise.reject({ kind: "failed", message: "bd broke" }));
    app.render.mockClear();
    await loadBeadIds("r");
    expect([chat.beadColumns.has("r"), chat.beadNeedsYou.has("r"), chat.beadMarks.has("r"), chat.beadPriority.has("r")]).toEqual([false, false, false, false]);
    // A filed ask stays filed, and its pill stays a pill.
    expect([chat.filedFor.get("r")?.get("01M9P4H7WAK72BYH7DB7A41HPR"), chat.beadIds.get("r")?.has("w")]).toEqual([["w"], true]);
    expect(app.render).toHaveBeenCalled();
  });

  it("goes red for a task that needs the person, and green or gray from the project's own tasks, read every few rounds", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    const task = (id: string, status: string, labels: string[] = []) => ({ id, title: id, description: "", status, issue_type: "task", priority: 2, assignee: status === "in_progress" ? "a" : null, labels, parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    let beads: unknown[] = [];
    answer(Array.from({ length: 40 }, () => () => Promise.resolve(busy)), () => beads);
    startLights();
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    // Its kitchen's agent is busy, but nothing of this project's is in progress.
    expect(lightOf(p)).toEqual({ color: "gray", why: "Nothing is in progress; 1 agent is working" });
    beads = [task("w", "in_progress")];
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(lightOf(p)).toEqual({ color: "green", why: "1 task is in progress; 1 agent is working" });
    beads = [task("w", "in_progress"), task("t", "open", ["needs-you"])];
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(lightOf(p)).toEqual({ color: "red", why: "1 task is blocked; 1 item needs you; 1 agent is working" });
    beads = [task("w", "in_progress"), task("t", "open", ["needs-you"]), task("b", "blocked")];
    await vi.advanceTimersByTimeAsync(LIGHT_MS * BEADS_EVERY);
    expect(lightOf(p)?.color).toBe("red");
  });

  it("goes red while an agent's marked question waits on the person's answer", () => {
    const p = app.state.projects[0] as never;
    app.state.status.set("p", busy);
    const ask = "<!-- yoke:needs-answer -->\nWhich account should I bill?";
    chat.threads.set("p", [{ type: "posted", id: "o1", at: 2, file: "o1.md", text: ask }]);
    expect(lightOf(p)).toEqual({ color: "red", why: "1 question waits on your answer; 1 agent is working" });
    // The Inbox lists the question itself; what it has no row for still turns this one red.
    expect(lightBesidesInbox(p)?.color).toBe("green");
    room.waitingToJoin.mockReturnValueOnce([{ name: "Mary" }]);
    expect(lightBesidesInbox(p)?.color).toBe("red");
    chat.threads.set("p", [{ type: "posted", id: "o1", at: 2, file: "o1.md", text: ask }, { type: "sent", id: "m", at: 3, text: "The team one", to: "p", label: "Concierge" }]);
    expect(lightOf(p)?.color).toBe("green");
    chat.threads.delete("p");
  });

  it("says a kitchen's agents are shared when another project uses the same kitchen", () => {
    const yoke = { id: "y", name: "Yoke", kitchen: { host: "local", name: "yoke" }, folder: "/y" };
    const site = { id: "d", name: "DROdio", kitchen: { host: "local", name: "yoke" }, folder: "/d" };
    const other = { id: "o", name: "Other", kitchen: { host: "imac", name: "yoke" }, folder: "/o" };
    app.state.projects = [yoke, site, other] as never;
    app.state.status.set("y", busy);
    app.state.status.set("o", busy);
    expect(lightOf(yoke as never)?.why).toBe("1 agent is working in the yoke swarm, which this project shares with DROdio");
    // Same kitchen name on another Mac is another kitchen.
    expect(lightOf(other as never)?.why).toBe("1 agent is working");
  });
});
