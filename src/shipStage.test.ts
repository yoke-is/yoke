// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RETRY_MAX_MS, RETRY_MS, STAGE_MS, forgetShipping, taskShipping } from "./shipStage";
import { observeStop } from "./stopSignal";

type Answer = { state: string | null; live?: string | null } | Error;
function github(answers: Answer[]) {
  return vi.fn(async () => {
    const a = answers.shift() ?? { state: null };
    if (a instanceof Error) throw a;
    return a;
  });
}
/** Draw the card once and wait for any read it started. */
async function draw(call: ReturnType<typeof github>, reason = "Merged in #7") {
  const { now, next } = taskShipping(call as never, "p1", reason);
  return { now: now?.words ?? null, next: (await next)?.words ?? null, asked: next !== null };
}

beforeEach(() => { forgetShipping(); observeStop(false); vi.useFakeTimers({ toFake: ["Date"] }); });
afterEach(() => vi.useRealTimers());

it("never reads again a pull request that is in production or closed without merging", async () => {
  for (const answer of [{ state: "merged", live: "release v1" }, { state: "closed" }]) {
    forgetShipping();
    const call = github([answer]);
    await draw(call);
    vi.setSystemTime(Date.now() + 7 * 86_400_000);
    expect((await draw(call)).asked).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
  }
});

it("reads an open or merged one again only after a while", async () => {
  const call = github([{ state: "open" }, { state: "merged" }]);
  expect(await draw(call)).toEqual({ now: null, next: "PR open", asked: true });
  vi.setSystemTime(Date.now() + STAGE_MS - 1);
  expect(await draw(call)).toEqual({ now: "PR open", next: null, asked: false });
  vi.setSystemTime(Date.now() + 1);
  expect(await draw(call)).toEqual({ now: "PR open", next: "Merged", asked: true });
  expect(call).toHaveBeenCalledTimes(2);
});

it("keeps showing what it knew through a failed read, and waits longer after each failure", async () => {
  const call = github([{ state: "merged" }, { state: null }, new Error("gh"), { state: null }]);
  await draw(call);
  vi.setSystemTime(Date.now() + STAGE_MS);
  expect(await draw(call)).toEqual({ now: "Merged", next: "Merged", asked: true });
  for (const wait of [RETRY_MS, 2 * RETRY_MS]) {
    vi.setSystemTime(Date.now() + wait - 1);
    expect((await draw(call)).asked).toBe(false);
    vi.setSystemTime(Date.now() + 1);
    expect(await draw(call)).toEqual({ now: "Merged", next: "Merged", asked: true });
  }
  expect(call).toHaveBeenCalledTimes(4);
  // The wait stops growing at its cap.
  const failing = github(Array.from({ length: 12 }, () => ({ state: null })));
  forgetShipping();
  for (let i = 0; i < 10; i++) { await draw(failing); vi.setSystemTime(Date.now() + RETRY_MAX_MS); }
  expect(failing).toHaveBeenCalledTimes(10);
});

it("asks again at once after a read the stop refused", async () => {
  const call = github([Object.assign(new Error("stopped"), { kind: "stopped" }) as never, { state: "open" }]);
  await draw(call);
  expect(await draw(call)).toEqual({ now: null, next: "PR open", asked: true });
});
