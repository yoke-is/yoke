import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const app = { call, render: vi.fn(), state: { projects: [] as { id: string; kitchen: { host: string } }[], status: new Map() } };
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

describe("status lights", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockReset();
  });

  it("a hung project doesn't hold back the others or get asked twice", async () => {
    app.state.projects = [
      { id: "slow", kitchen: { host: "imac" } },
      { id: "fast", kitchen: { host: "local" } },
    ];
    const asked: string[] = [];
    let n = 0;
    call.mockImplementation((_cmd: string, a: { id: string }) => {
      asked.push(a.id);
      if (a.id === "slow") return new Promise(() => {});
      n += 1;
      return Promise.resolve(n === 1 ? [{ id: "x", title: "X", status: "open", issue_type: "task", priority: 2, labels: ["blocked"], parent: null, dependencies: [], description: "", assignee: null, created_at: null, updated_at: null, closed_at: null }] : []);
    });
    const { ensureLights, lightOf } = await import("./statusLights");
    ensureLights();
    await Promise.resolve();
    await Promise.resolve();
    expect(lightOf(app.state.projects[1] as never)?.color).toBe("yellow");
    ensureLights();
    expect(asked).toEqual(["slow", "fast"]);
  });
});
