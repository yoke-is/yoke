// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { KitchenCard } from "../kitchensLogic";

const setup = vi.hoisted(() => ({ shown: vi.fn() }));
vi.mock("./workerSetup", () => ({ workerSetup: () => Object.assign(document.createElement("form"), { className: "worker-form" }), workerSetupShown: setup.shown }));
const { macsSection } = await import("./macsSection");

const card = (over: Partial<KitchenCard>): KitchenCard => ({
  host: "local", name: "yoke", folder: null, projects: [], concierge: false, reach: "ok", problem: null,
  sous: "idle", sous_blocked: false, cooks_busy: 0, cooks_blocked: 0, cooks_total: 0, unread: 0, ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 0));
let stop = () => {};
afterEach(() => { stop(); vi.useRealTimers(); });

it("lists the other Macs and says which one it can't reach, in the app's words", async () => {
  const call = vi.fn(async () => [
    card({}),
    card({ host: "air.local" }),
    card({ host: "imac.local", reach: "unreachable", problem: "can't reach imac.local: ssh: Could not resolve hostname imac.local" }),
  ]) as never;
  const s = macsSection(call);
  stop = s.stop;
  await settle();
  const rows = [...s.element.querySelectorAll(".macs li")];
  expect(rows.map((r) => r.querySelector("strong")!.textContent)).toEqual(["air.local", "imac.local"]);
  expect(rows[0].querySelector(".error")).toBeNull();
  expect(rows[1].querySelector(".error")!.textContent).toBe("Can't reach imac.local: ssh: Could not resolve hostname imac.local");
  expect(s.element.querySelector("h2")!.textContent).toBe("Macs");
});

it("Add a Mac opens the worker setup in place", async () => {
  const s = macsSection((async () => []) as never);
  stop = s.stop;
  const add = [...s.element.querySelectorAll("button")].find((b) => b.textContent === "Add a Mac")!;
  const steps = s.element.querySelector<HTMLElement>("#mac-setup")!;
  expect([steps.hidden, add.getAttribute("aria-expanded")]).toEqual([true, "false"]);
  add.click();
  expect([steps.hidden, add.getAttribute("aria-expanded")]).toEqual([false, "true"]);
  expect(steps.querySelector(".worker-form")).not.toBeNull();
  expect(setup.shown).toHaveBeenCalled();
});

it("reads again every few seconds until Settings closes, and keeps the last list through a failed read", async () => {
  vi.useFakeTimers();
  let answer: () => KitchenCard[] = () => [card({ host: "imac.local" })];
  const call = vi.fn(async () => answer()) as never;
  const s = macsSection(call);
  stop = s.stop;
  await vi.advanceTimersByTimeAsync(0);
  answer = () => { throw new Error("offline"); };
  await vi.advanceTimersByTimeAsync(10_000);
  expect(s.element.querySelector(".macs strong")!.textContent).toBe("imac.local");
  answer = () => [card({ host: "imac.local", reach: "unreachable", problem: "timed out" })];
  await vi.advanceTimersByTimeAsync(10_000);
  expect(s.element.querySelector(".macs .error")!.textContent).toBe("Can't reach imac.local: timed out");
  s.stop();
  const calls = (call as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
  await vi.advanceTimersByTimeAsync(30_000);
  expect((call as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(calls);
});
