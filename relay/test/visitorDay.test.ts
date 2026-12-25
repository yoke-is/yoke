import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { createHostingCheck } from "../src/hostingCheck";
import { scriptName } from "../src/deploy";
import { DeployMeter, RENEW_RETRY_MS } from "../src/deployMeter";
import { pacificDay, pacificDayEnd, type VisitorDay } from "../src/visitorDay";

const DAY = 24 * 60 * 60 * 1000;
const key = "local-only-test-key-not-a-real-secret";
let sequence = 0, name: string, owner: string;
const meter = (n = name) => env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(n));
const live = async (paid_until: number) => {
  owner = `user_visitors${sequence++}`; name = await scriptName(owner, "site");
  await runInDurableObject(meter(), async (_, state) => {
    await state.storage.put({ meter: { user: owner, project: "site", name, period: 1, paid_until, state: "live" }, guarded: true, access: "public" });
    await state.storage.setAlarm(paid_until);
  });
};
const kept = (n = name) => runInDurableObject(meter(n), async (_, state) => ({ secret: await state.storage.get<VisitorDay>("visitor_day"), alarm: await state.storage.getAlarm() }));
const check = async (query = "?visitors=1") => (await worker.fetch(await createHostingCheck(`https://relay.example.test/api/preview-access/${name}${query}`, "", key), { ...env, DEPLOY_HOSTING_CHECK_KEY: key } as unknown as Env)).json<{ visitors?: VisitorDay }>();

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("a hosted page's visitor secret", () => {
  it("knows when a Pacific day ends, in winter, summer and as the clocks change", () => {
    for (const [at, end] of [
      ["2026-12-25T07:59:59Z", "2026-12-25T08:00:00.000Z"], ["2026-12-25T08:00:00Z", "2026-12-26T08:00:00.000Z"],
      ["2026-07-01T12:00:00Z", "2026-07-02T07:00:00.000Z"],
      ["2027-03-14T08:00:00Z", "2027-03-15T07:00:00.000Z"], ["2026-11-01T07:00:00Z", "2026-11-02T08:00:00.000Z"],
    ] as const) expect(new Date(pacificDayEnd(Date.parse(at))).toISOString()).toBe(end);
  });

  it("is one random secret for a page and day, given only to the dispatcher and only when it asks", async () => {
    await live(Date.now() + 20 * DAY);
    expect((await check("")).visitors).toBeUndefined();
    expect((await kept()).secret).toBeUndefined();
    const { visitors } = await check();
    expect(visitors).toEqual({ day: pacificDay(Date.now()), secret: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect((await check()).visitors).toEqual(visitors);
    const own = await worker.fetch(new Request(`https://relay.internal/api/preview-access/${name}?visitors=1`), env as Env);
    expect(own.status).toBe(200);
    expect(await own.json()).not.toHaveProperty("visitors");
    await live(Date.now() + 20 * DAY);
    expect((await check()).visitors!.secret).not.toBe(visitors!.secret);
  });

  it("is deleted when the day ends, and the renewal keeps its time", async () => {
    const paid = Date.now() + 20 * DAY;
    await live(paid);
    const { visitors } = await check();
    expect((await kept()).alarm).toBe(pacificDayEnd(Date.now()));
    vi.useFakeTimers({ toFake: ["Date"], now: pacificDayEnd(Date.now()) });
    expect(await runDurableObjectAlarm(meter())).toBe(true);
    expect(await kept()).toEqual({ secret: undefined, alarm: paid });
    expect((await check()).visitors!.secret).not.toBe(visitors!.secret);
  });

  it("is replaced on the next day even if the alarm hasn't run", async () => {
    await live(Date.now() + 20 * DAY);
    const { visitors } = await check();
    vi.useFakeTimers({ toFake: ["Date"], now: pacificDayEnd(Date.now()) + 1 });
    const next = (await check()).visitors!;
    expect(next.day).not.toBe(visitors!.day);
    expect(next.secret).not.toBe(visitors!.secret);
  });

  it("never moves a renewal, or a retry due the same day", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2030-01-10T20:00:00Z") });
    await live(Date.now() + 60_000);
    await check();
    expect((await kept()).alarm).toBe(Date.now() + 60_000);
    await live(Date.now() - 60_000);
    await runInDurableObject(meter(), (_, state) => state.storage.setAlarm(Date.now() + RENEW_RETRY_MS));
    await check();
    expect((await kept()).alarm).toBe(Date.now() + RENEW_RETRY_MS);
  });

  it("goes at the day's end though a renewal just before it failed, and the retry comes then", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2030-01-11T07:55:00Z") });
    await live(Date.now() - 1000);
    await check();
    await runInDurableObject(env.CREDITS.get(env.CREDITS.idFromName(owner)), (_, state) => state.storage.put("deploys_live", ["site"]));
    await runInDurableObject(meter(), object => { vi.spyOn(object as unknown as { charge(): Promise<boolean> }, "charge").mockRejectedValue(new Error("down")); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await runDurableObjectAlarm(meter())).toBe(true);
    expect(await kept()).toEqual({ secret: expect.anything(), alarm: Date.parse("2030-01-11T08:00:00Z") });
  });

  it("gets an alarm to delete it when none was set", async () => {
    await live(Date.now() + 20 * DAY);
    await runInDurableObject(meter(), (_, state) => state.storage.deleteAlarm());
    await check();
    expect((await kept()).alarm).toBe(pacificDayEnd(Date.now()));
  });

  it.each(["put", "setAlarm"] as const)("lets the visitor in uncounted, and keeps no secret, when storage's %s fails", async method => {
    await live(Date.now() + 20 * DAY);
    const running = await runInDurableObject(meter(), (object, state) => { vi.spyOn(state.storage, method).mockRejectedValue(new Error("down")); return { object }; });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = await check();
    expect(answer).toMatchObject({ ok: true });
    expect(answer).not.toHaveProperty("visitors");
    expect(logged.mock.calls).toEqual([["visitor secret not made:", "Error"]]);
    expect((await kept()).secret).toBeUndefined();
    expect(await runInDurableObject(meter(), object => object === running.object)).toBe(true);
  });

  it("asks again without counting when the whole counting check fails, and only then", async () => {
    await live(Date.now() + 20 * DAY);
    const asked = vi.spyOn(DeployMeter.prototype, "resolveAccess").mockRejectedValueOnce(new Error("reset"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = await check();
    expect(answer).toMatchObject({ ok: true });
    expect(answer).not.toHaveProperty("visitors");
    expect(asked).toHaveBeenCalledTimes(2);
    expect(logged.mock.calls).toEqual([["preview check failed while counting:", "Error"]]);
    asked.mockRejectedValueOnce(new Error("reset"));
    expect(await check("")).toEqual({ error: "access_unavailable" });
  });

  it("goes when its day ends though a deploy replaced the alarm, before midnight or just after", async () => {
    const paid = Date.now() + 20 * DAY;
    await live(paid);
    await check();
    expect(await meter().beforeDeploy(owner, "site", name)).toEqual({ ok: true, was: "live" });
    expect((await kept()).alarm).toBe(pacificDayEnd(Date.now()));
    vi.useFakeTimers({ toFake: ["Date"], now: pacificDayEnd(Date.now()) + 1 });
    await meter().beforeDeploy(owner, "site", name);
    expect(await kept()).toEqual({ secret: undefined, alarm: paid });
  });

  it("goes when a new preview's upload fails", async () => {
    await live(Date.now() + 20 * DAY);
    await check();
    await meter().uploadFailed("none");
    expect(await kept()).toEqual({ secret: undefined, alarm: null });
  });

  it("goes when the preview is taken down", async () => {
    await live(Date.now() + 20 * DAY);
    await check();
    await meter().takenDown();
    expect(await kept()).toEqual({ secret: undefined, alarm: null });
  });
});
