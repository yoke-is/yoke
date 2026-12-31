// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const published: [string, unknown][] = [];
const app = {
  call,
  render: vi.fn(),
  showNotice: vi.fn(),
  refreshProject: vi.fn(),
  swarmPreparing: () => false,
  statusWriter: (id: string) => (st: unknown) => {
    published.push([id, st]);
    app.state.status.set(id, st);
  },
  state: { role: "host", loaded: true, loadError: null as string | null, projects: [] as { id: string; name?: string; kitchen: { host: string } }[], status: new Map(), beads: new Map() },
};
vi.mock("./app", () => app);

const busy = [{ name: "a", role: "eng", state: "busy", active: "t1" }];

describe("ensureBrief", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    call.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("waits after a failed brief before asking again, and names the ticket once it arrives", async () => {
    const { agents, ensureBrief } = await import("./agents");
    call.mockRejectedValueOnce({ kind: "unreachable", message: "can't reach box" });
    ensureBrief("p", busy);
    await vi.runAllTimersAsync();
    expect(call).toHaveBeenCalledTimes(1);
    ensureBrief("p", busy);
    vi.advanceTimersByTime(14_000);
    ensureBrief("p", busy);
    expect(call).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    call.mockResolvedValueOnce({ tickets: { t1: "Make it fast" }, last_reports: {} });
    ensureBrief("p", busy);
    await vi.runAllTimersAsync();
    expect(call).toHaveBeenCalledTimes(2);
    expect(agents.briefs.get("p")?.tickets.t1).toBe("Make it fast");
    ensureBrief("p", busy);
    expect(call).toHaveBeenCalledTimes(2);
  });
});

describe("auto-retire sweep", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    call.mockReset();
    app.showNotice.mockReset();
    app.state.role = "host";
    app.state.projects = [
      { id: "a", name: "A", kitchen: { host: "local" } },
      { id: "b", name: "B", kitchen: { host: "local" } },
    ];
  });

  it("clocks out a due agent unwarned, never the Concierge, and goes on past a project it can't read", async () => {
    const { autoRetire, sweepIdle } = await import("./agents");
    const idle = { agents: [{ name: "sous", role: "sous", state: "idle" }, { name: "rev", role: "eng", state: "idle", active: null }] };
    call.mockImplementation(async (cmd: string, args: { id: string }) => {
      if (cmd === "kitchen_status") {
        if (args.id === "a") throw { kind: "unreachable", message: "can't reach a" };
        return idle;
      }
      return cmd === "agent_retire_finished" ? { state: "retired" } : null;
    });
    for (let t = 0; t <= autoRetire.delayMs; t += 60_000) await sweepIdle(t);
    const retires = call.mock.calls.filter(([cmd]) => cmd === "agent_retire_finished");
    expect(retires).toEqual([["agent_retire_finished", { id: "b", cook: "rev", idle: 120_000 }]]);
    expect(app.showNotice).toHaveBeenCalledWith("Retired rev in B, idle 2m");
    expect(published.at(-1)).toEqual(["b", idle]);
  });

  it("leaves an idle improver past the delay while its project keeps improving, and retires it once that is off", async () => {
    const { autoRetire, sweepIdle } = await import("./agents");
    app.state.projects = [{ id: "b", name: "B", kitchen: { host: "local" }, improving: true } as never, { id: "c", name: "C", kitchen: { host: "local" } }];
    const idle = { agents: [{ name: "improver", role: "eng", state: "idle", active: null }] };
    // A retired agent leaves its kitchen's list.
    const gone = new Set<string>();
    call.mockImplementation(async (cmd: string, args: { id: string }) => {
      if (cmd === "agent_retire_finished") return gone.add(args.id), { state: "retired" };
      return cmd === "kitchen_status" ? (gone.has(args.id) ? { agents: [] } : idle) : null;
    });
    for (let t = 0; t <= 3 * autoRetire.delayMs; t += 60_000) await sweepIdle(t);
    // C, without Keep improving, loses its idle improver; B keeps its own.
    expect(call.mock.calls.filter(([cmd]) => cmd === "agent_retire_finished")).toEqual([["agent_retire_finished", { id: "c", cook: "improver", idle: 120_000 }]]);
    (app.state.projects[0] as { improving?: boolean }).improving = false;
    // Turned off, it gets the whole delay from then, not at once.
    const off = 3 * autoRetire.delayMs + 60_000;
    for (let t = off; t < off + autoRetire.delayMs - 60_000; t += 60_000) await sweepIdle(t);
    expect(call.mock.calls.filter(([cmd]) => cmd === "agent_retire_finished").length).toBe(1);
    await sweepIdle(off + autoRetire.delayMs);
    expect(call.mock.calls.filter(([cmd]) => cmd === "agent_retire_finished").at(-1)).toEqual(["agent_retire_finished", { id: "b", cook: "improver", idle: 180_000 }]);
  });

  it("stops for a Keep, a switch-off or a new delay made during the sweep, and waits a whole delay after a failed retire", async () => {
    for (const change of ["keep", "off", "delay"]) {
      vi.resetModules();
      const { autoRetire, sweepIdle } = await import("./agents");
      const { setDelay } = await import("./autoRetire");
      app.state.projects = [{ id: "b", name: "B", kitchen: { host: "local" } }];
      const two = { agents: [{ name: "r1", role: "eng", state: "idle" }, { name: "r2", role: "eng", state: "idle" }] };
      let retired = 0;
      call.mockImplementation(async (cmd: string) => {
        if (cmd === "kitchen_status") return two;
        if (cmd === "agent_retire_finished") {
          retired++;
          if (change === "keep") autoRetire.kept.add("b:r2");
          else if (change === "off") autoRetire.on = false;
          else setDelay(autoRetire, 4 * 3600_000);
          throw { kind: "tool", message: "kitchen said no" };
        }
      });
      for (let t = 0; t <= 120_000; t += 60_000) await sweepIdle(t);
      expect(retired).toBe(1);
      expect(app.showNotice).toHaveBeenLastCalledWith("Couldn't auto-retire r1 in B: kitchen said no");
      await sweepIdle(180_000);
      expect(retired).toBe(1);
    }
  });

  it("looks again every 10 minutes at one the host app keeps, however long it is idle", async () => {
    const { sweepIdle } = await import("./agents");
    app.state.projects = [{ id: "b", name: "B", kitchen: { host: "local" } }];
    let agents = [{ name: "waits", role: "eng", state: "idle" }];
    let finished = false;
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "kitchen_status") return { agents };
      if (cmd !== "agent_retire_finished") return null;
      if (!finished) return { state: "waiting" };
      agents = [];
      return { state: "retired" };
    });
    const looks = () => call.mock.calls.filter(([cmd]) => cmd === "agent_retire_finished").length;
    for (let t = 0; t <= 182 * 60_000; t += 60_000) await sweepIdle(t);
    expect(looks()).toBe(19);
    expect(app.showNotice).not.toHaveBeenCalled();
    finished = true;
    for (let t = 183 * 60_000; t <= 192 * 60_000; t += 60_000) await sweepIdle(t);
    expect(app.showNotice.mock.calls).toEqual([["Retired waits in B, idle 3h 12m"]]);
  });

  it("retires from no swarm that hasn't opted in: another Mac's, one added later, or any before the list loads", async () => {
    const { autoRetire, sweepIdle } = await import("./agents");
    const retiredIn = () => call.mock.calls.filter(([cmd]) => cmd === "agent_retire_finished").map(([, a]) => a.id);
    call.mockImplementation(async (cmd: string) => (cmd === "kitchen_status" ? { agents: [{ name: "rev", role: "eng", state: "idle" }] } : cmd === "agent_retire_finished" ? { state: "waiting" } : null));
    app.state.projects = [];
    app.state.loaded = false;
    await sweepIdle(0);
    // A list that failed to load counts as loaded, and is empty.
    app.state.loaded = true;
    app.state.loadError = "can't read projects.json";
    await sweepIdle(1);
    app.state.loadError = null;
    app.state.projects = [{ id: "here", name: "Here", kitchen: { host: "local" } }, { id: "away", name: "Away", kitchen: { host: "imac" } }];
    for (let t = 60_000; t <= 180 * 60_000; t += 60_000) await sweepIdle(t);
    app.state.projects.push({ id: "later", name: "Later", kitchen: { host: "local" } });
    for (let t = 181 * 60_000; t <= 360 * 60_000; t += 60_000) await sweepIdle(t);
    expect(new Set(retiredIn())).toEqual(new Set(["here"]));
    autoRetire.projects!.add("away");
    for (let t = 361 * 60_000; t <= 364 * 60_000; t += 60_000) await sweepIdle(t);
    expect(new Set(retiredIn())).toEqual(new Set(["here", "away"]));
  });

  it("redraws after a sweep only when what it read changed on screen", async () => {
    const { sweepIdle } = await import("./agents");
    app.state.projects = [{ id: "b", name: "B", kitchen: { host: "local" } }];
    app.state.status.clear();
    let agents = [{ name: "rev", role: "eng", state: "idle", active: null as string | null, active_seconds: null as number | null }];
    call.mockImplementation(async (cmd: string) => (cmd === "kitchen_status" ? { kitchen_id: "k", agents } : null));
    // The status lights already read these agents: only the new retire countdown is news.
    app.state.status.set("b", { kitchen_id: "k", agents });
    app.render.mockClear();
    await sweepIdle(0);
    expect(app.render).toHaveBeenCalledTimes(1);
    // Same agents and the same idle clock: only when they were last seen moved.
    await sweepIdle(60_000);
    expect(app.render).toHaveBeenCalledTimes(1);
    agents = [{ name: "rev", role: "eng", state: "busy", active: "t1", active_seconds: 5 }];
    await sweepIdle(120_000);
    expect(app.render).toHaveBeenCalledTimes(2);
    // A busy agent's ticket clock moves on every read; the live view shows it from its own reads.
    agents = [{ name: "rev", role: "eng", state: "busy", active: "t1", active_seconds: 65 }];
    await sweepIdle(180_000);
    expect(app.render).toHaveBeenCalledTimes(2);
  });

  it("drains a retire countdown's ring on each clock tick, with no redraw", async () => {
    const { autoRetire } = await import("./agents");
    const { countdownRing } = await import("./components/agentsPanel");
    const { tickClocks } = await import("./components/chatView");
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const at = 1_000_000 + autoRetire.delayMs / 2;
      const n = document.createElement("span");
      Object.assign(n.dataset, { retiresAt: String(at), show: "ring" });
      const count = document.createElement("span");
      count.append(countdownRing(0.5), n);
      document.body.append(count);
      const arc = () => count.querySelector(".ring .arc")?.getAttribute("stroke-dasharray");
      const half = arc();
      app.render.mockClear();
      now.mockReturnValue(1_000_000 + autoRetire.delayMs / 4);
      tickClocks();
      expect(arc()).not.toBe(half);
      expect(arc()).toBe(countdownRing(0.25).querySelector(".arc")!.getAttribute("stroke-dasharray"));
      expect(count.querySelectorAll(".ring")).toHaveLength(1);
      expect(app.render).not.toHaveBeenCalled();
      count.remove();
    } finally {
      now.mockRestore();
    }
  });

  it("never sweeps from a guest's window", async () => {
    const { sweepIdle } = await import("./agents");
    app.state.role = "guest";
    await sweepIdle(0);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("status lights", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockReset();
  });

  it("a hung project doesn't hold back the others or get asked twice", async () => {
    app.state.status.clear();
    const _cmds = () => call.mock.calls.map((c) => c[0]);
    app.state.projects = [
      { id: "slow", kitchen: { host: "imac" } },
      { id: "fast", kitchen: { host: "local" } },
    ];
    const asked: string[] = [];
    let n = 0;
    call.mockImplementation((cmd: string, a: { id: string }) => {
      // The lights also read each project's beads now and then; this is about kitchen status.
      if (cmd === "beads_list") return Promise.resolve([]);
      asked.push(a.id);
      if (a.id === "slow") return new Promise(() => {});
      n += 1;
      return Promise.resolve({ kitchen_id: "k", agents: n === 1 ? [{ name: "b", role: "eng", state: "idle", active: null, blocked: { reason: "login" } }] : [] });
    });
    const { ensureLights, lightOf } = await import("./statusLights");
    ensureLights();
    await vi.waitFor(() => expect(lightOf(app.state.projects[1] as never)?.color).toBe("red"));
    expect(_cmds().filter((c) => c === "kitchen_status")).toEqual(["kitchen_status", "kitchen_status"]);
    ensureLights();
    expect(asked).toEqual(["slow", "fast"]);
  });
});

describe("staffing and idle-retirement integration", () => {
  beforeEach(() => { vi.resetModules(); call.mockReset(); app.state.role = "host"; app.state.projects = [{ id: "p", kitchen: { host: "local" } }]; });
  it("loads staffed agents and mirrors Keep to the backend", async () => {
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "autoscale_state") return { enabled: true, managed: [{ change: { project: "p", name: "Atlas" } }] };
      if (cmd === "kitchen_status") return { kitchen_id: "k", agents: [] };
      return null;
    });
    const { autoRetire, sweepIdle, keepAgent } = await import("./agents");
    await sweepIdle(0);
    expect(autoRetire.staffed?.has("p:Atlas")).toBe(true);
    keepAgent("p", "Atlas", true);
    expect(call).toHaveBeenCalledWith("autoscale_kept", { kept: expect.arrayContaining(["p:Atlas"]) });
  });
  it("says auto-retire is held up when Keep can't be saved, and sends the list again until it is", async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) });
    app.showNotice.mockReset();
    let down = true;
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "autoscale_kept" && down) throw new Error("disk full");
      if (cmd === "autoscale_state") return { enabled: false, managed: [] };
      if (cmd === "kitchen_status") return { kitchen_id: "k", agents: [] };
      return null;
    });
    const sent = () => call.mock.calls.filter((c) => c[0] === "autoscale_kept").map((c) => c[1].kept);
    try {
      let { sweepIdle, keepAgent } = await import("./agents");
      keepAgent("p", "Atlas", true);
      await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledTimes(1));
      expect(app.showNotice.mock.calls[0][0]).toBe("Keep is on here but couldn't be saved, so automatic staffing may still retire this agent. Yoke tries again every minute. Press Stop if it must stay.");
      keepAgent("p", "Atlas", false);
      await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledTimes(2));
      expect(app.showNotice.mock.calls[1][0]).toBe("Keep is off here but couldn't be saved, so auto-retire and automatic staffing may still keep this agent. Yoke tries again every minute.");
      expect(sent()).toEqual([["p:Atlas"], []]);
      // Quietly, and after Yoke was quit and opened again too.
      await sweepIdle(0);
      expect(sent()).toHaveLength(3);
      vi.resetModules();
      ({ sweepIdle, keepAgent } = await import("./agents"));
      down = false;
      await sweepIdle(60_000);
      expect(sent()).toEqual([["p:Atlas"], [], [], []]);
      await sweepIdle(120_000);
      expect(sent()).toHaveLength(4);
      expect(app.showNotice).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });
  it("sends one Keep list at a time, and the newest last", async () => {
    const answers: (() => void)[] = [];
    call.mockImplementation((cmd: string) => cmd === "autoscale_kept" ? new Promise<void>((done) => answers.push(done)) : Promise.resolve(null));
    const { autoRetire, keepAgent } = await import("./agents");
    autoRetire.kept.clear();
    const sent = () => call.mock.calls.filter((c) => c[0] === "autoscale_kept").map((c) => c[1].kept);
    keepAgent("p", "Atlas", true);
    keepAgent("p", "Birch", true);
    keepAgent("p", "Atlas", false);
    expect(sent()).toEqual([["p:Atlas"]]);
    answers[0]();
    await vi.waitFor(() => expect(sent()).toEqual([["p:Atlas"], ["p:Birch"]]));
    answers[1]();
    keepAgent("p", "Birch", false);
    await vi.waitFor(() => expect(sent()).toHaveLength(3));
    answers[2]();
    expect(sent()[2]).toEqual([]);
  });
  it("leaves warm researchers to staffing while staffing is off", async () => {
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "autoscale_state") return { enabled: false, managed: [{ change: { project: "p", name: "Atlas" } }, { change: { project: "p", name: "researcher-1", researcher: true } }] };
      if (cmd === "kitchen_status") return { kitchen_id: "k", agents: [] };
      return null;
    });
    const { autoRetire, sweepIdle } = await import("./agents");
    await sweepIdle(0);
    expect([...(autoRetire.staffed ?? [])]).toEqual(["p:researcher-1"]);
  });
});
