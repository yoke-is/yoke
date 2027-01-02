// @vitest-environment node
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error a plain script, without types
import { starve } from "./starve.mjs";

const started: ChildProcess[] = [];
afterEach(() => { for (const p of started.splice(0)) p.kill("SIGKILL"); });
const start = (code: string) => {
  const p = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  started.push(p);
  return p;
};
const idle = () => start("setInterval(() => {}, 1000)").pid!;
const paused = (pid: number) => execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("T");
/** Long enough that a pause under way is still on when the test looks. */
const LONG = { paused: 1e9, running: 0 };
const soon = { timeout: 4000, interval: 20 };

it("pauses the process again and again, and says so", async () => {
  const pid = idle();
  const stop = starve(pid, { paused: 20, running: 5 });
  // Not counting how long the helper takes to start.
  await vi.waitFor(() => expect(paused(pid)).toBe(true), { ...soon, interval: 1 });
  await new Promise((r) => setTimeout(r, 1000));
  const { pauses, ms } = await stop();
  expect(pauses).toBeGreaterThan(3);
  expect(ms).toBeGreaterThan(0);
  expect(paused(pid)).toBe(false);
}, 15_000);

it("lets a paused process run again once told to stop", async () => {
  const pid = idle();
  const stop = starve(pid, LONG);
  await vi.waitFor(() => expect(paused(pid)).toBe(true), soon);
  await stop();
  expect(paused(pid)).toBe(false);
}, 15_000);

it("lets a paused process run again when the check that asked is killed", async () => {
  const pid = idle();
  const check = start(`import(${JSON.stringify(new URL("./starve.mjs", import.meta.url).href)}).then((m) => m.starve(${pid}, ${JSON.stringify(LONG)}))`);
  await vi.waitFor(() => expect(paused(pid)).toBe(true), soon);
  check.kill("SIGKILL");
  await vi.waitFor(() => expect(paused(pid)).toBe(false), soon);
}, 15_000);

it("ends quietly when the process it pauses is gone", async () => {
  const pid = idle();
  const stop = starve(pid, { paused: 5, running: 5 });
  started[0].kill("SIGKILL");
  await expect(stop()).resolves.toMatchObject({ pauses: expect.any(Number) });
});

it("refuses what names more than one process", () => {
  for (const pid of [0, -1, 1, NaN, undefined]) expect(() => starve(pid)).toThrow("Not a process to pause");
});
