import { beforeEach, expect, it, vi } from "vitest";
const call = vi.hoisted(() => vi.fn());
vi.mock("./app", () => ({ call }));
beforeEach(() => { vi.resetModules(); call.mockReset(); });
const tick = { lines: 0, sent: 0, found: 0, sent_today: 12, day_cap: 600, errors: [] };

it("does not show a prior person's counts or a late response from their read", async () => {
  const { tickSessions, sessionTick } = await import("./sessionsTick");
  const { memoryIdentityChanged } = await import("./memoryIdentity");
  call.mockResolvedValueOnce({ p: tick });
  await tickSessions();
  expect(sessionTick("p")).toEqual(tick);
  let finish!: (v: unknown) => void;
  call.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = tickSessions();
  memoryIdentityChanged();
  expect(sessionTick("p")).toBeUndefined();
  finish({ p: { ...tick, sent_today: 90 } });
  await pending;
  expect(sessionTick("p")).toBeUndefined();
});

it("replaces stale counts with a readable failure and recovers next round", async () => {
  const { tickSessions, sessionTick, sessionError } = await import("./sessionsTick");
  call.mockResolvedValueOnce({ p: tick }); await tickSessions();
  call.mockRejectedValueOnce(new Error("private diagnostic")); await tickSessions();
  expect(sessionTick("p")).toBeUndefined();
  expect(sessionError()).toContain("retry next minute");
  expect(sessionError()).not.toContain("private diagnostic");
  call.mockResolvedValueOnce({ p: tick }); await tickSessions();
  expect(sessionError()).toBeNull(); expect(sessionTick("p")).toEqual(tick);
});

it("keeps only one round in flight", async () => {
  const { tickSessions } = await import("./sessionsTick");
  let finish!: (v: unknown) => void;
  call.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = tickSessions(); await tickSessions();
  expect(call).toHaveBeenCalledTimes(1);
  finish({}); await pending;
});
