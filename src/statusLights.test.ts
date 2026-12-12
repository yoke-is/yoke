// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => {
  const state = { projects: [{ id: "p", kitchen: { host: "imac" } }], status: new Map<string, unknown>() };
  return { call: vi.fn(), render: vi.fn(), state, statusWriter: (id: string) => (st: unknown) => state.status.set(id, st) };
});
vi.mock("./app", () => app);

const { LIGHT_MS, lightOf, startLights } = await import("./statusLights");

afterEach(() => vi.useRealTimers());

describe("status lights", () => {
  it("turns red when a host that was fine stops answering, and stays put on other failures", async () => {
    vi.useFakeTimers();
    const p = app.state.projects[0] as never;
    app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "a", role: "eng", state: "busy", active: "t1" }] });
    expect(lightOf(p)?.color).toBe("green");
    startLights();
    app.call.mockRejectedValueOnce({ kind: "failed", message: "bd broke" });
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)?.color).toBe("green");
    app.call.mockRejectedValueOnce({ kind: "unreachable", message: "can't reach imac" });
    await vi.advanceTimersByTimeAsync(LIGHT_MS);
    expect(lightOf(p)).toEqual({ color: "red", why: "Can't reach imac" });
  });
});
