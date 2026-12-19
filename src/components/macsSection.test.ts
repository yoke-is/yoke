// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { KitchenCard } from "../kitchensLogic";

const setup = vi.hoisted(() => ({ shown: vi.fn() }));
vi.mock("./workerSetup", () => ({ workerSetup: () => Object.assign(document.createElement("form"), { className: "worker-form" }), workerSetupShown: setup.shown }));
const { macsSection, openMacSetup } = await import("./macsSection");

const card = (over: Partial<KitchenCard>): KitchenCard => ({
  host: "local", name: "yoke", folder: null, projects: [], concierge: false, reach: "ok", problem: null,
  sous: "idle", sous_blocked: false, cooks_busy: 0, cooks_blocked: 0, cooks_total: 0, unread: 0, ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 0));
/** A backend whose `kitchens_overview` is `cards`; pairings come from `rows` (none by default). */
const backend = (cards: () => unknown, rows: () => unknown = () => ({ available: false, machines: [] })) =>
  vi.fn(async (cmd: string) => (cmd === "machine_state" ? rows() : cards()));
let stop = () => {};
afterEach(() => { stop(); vi.useRealTimers(); });

it("lists the other Macs and says which one it can't reach, without the raw ssh error", async () => {
  const call = backend(() => [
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
  expect(rows[1].querySelector(".error")!.textContent).toBe("Can't reach imac.local");
  expect(s.element.textContent).not.toContain("ssh");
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

it("opens the worker setup when asked from elsewhere, before or after the section is built", async () => {
  openMacSetup();
  const s = macsSection((async () => []) as never);
  stop = s.stop;
  const steps = s.element.querySelector<HTMLElement>("#mac-setup")!;
  expect(steps.hidden).toBe(false);
  stop();
  const later = macsSection((async () => []) as never);
  stop = later.stop;
  const again = later.element.querySelector<HTMLElement>("#mac-setup")!;
  // Asked once, opened once: the next Settings opens closed.
  expect(again.hidden).toBe(true);
  openMacSetup();
  expect(again.hidden).toBe(false);
  // Asking again while it's open keeps it open.
  openMacSetup();
  expect(again.hidden).toBe(false);
});

it("an older section stopped after a newer one is built leaves the newer one answering", async () => {
  const older = macsSection((async () => []) as never);
  const newer = macsSection((async () => []) as never);
  stop = () => { older.stop(); newer.stop(); };
  older.stop();
  openMacSetup();
  expect(newer.element.querySelector<HTMLElement>("#mac-setup")!.hidden).toBe(false);
});

it("reads again every few seconds until Settings closes, and drops the old rows when a read fails", async () => {
  vi.useFakeTimers();
  let answer: () => KitchenCard[] = () => [card({ host: "imac.local" })];
  const call = backend(() => answer()) as never;
  const s = macsSection(call);
  stop = s.stop;
  await vi.advanceTimersByTimeAsync(0);
  answer = () => { throw new Error("offline"); };
  await vi.advanceTimersByTimeAsync(10_000);
  expect(s.element.querySelector(".macs")!.textContent).toBe("Couldn't check the other Macs");
  answer = () => [card({ host: "imac.local", reach: "unreachable", problem: "timed out" })];
  await vi.advanceTimersByTimeAsync(10_000);
  expect(s.element.querySelector(".macs .error")!.textContent).toBe("Can't reach imac.local");
  // The same list as before a failure comes back after one.
  answer = () => { throw new Error("offline"); };
  await vi.advanceTimersByTimeAsync(10_000);
  expect(s.element.querySelector(".macs [role=status]")!.textContent).toBe("Couldn't check the other Macs");
  answer = () => [card({ host: "imac.local", reach: "unreachable", problem: "timed out" })];
  await vi.advanceTimersByTimeAsync(10_000);
  expect(s.element.querySelector(".macs .error")!.textContent).toBe("Can't reach imac.local");
  s.stop();
  const calls = (call as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
  await vi.advanceTimersByTimeAsync(30_000);
  expect((call as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(calls);
});

it("starts no read while one is still on its way, and drops an answer that lands after Settings closed", async () => {
  vi.useFakeTimers();
  const pending: ((cards: KitchenCard[]) => void)[] = [];
  const call = vi.fn((cmd: string) =>
    cmd === "machine_state" ? Promise.resolve({ available: false, machines: [] }) : new Promise<KitchenCard[]>((r) => pending.push(r))) as never;
  const s = macsSection(call);
  stop = s.stop;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(pending).toHaveLength(1);
  s.stop();
  pending[0]([card({ host: "imac.local" })]);
  await vi.advanceTimersByTimeAsync(0);
  expect(s.element.querySelectorAll(".macs li")).toHaveLength(0);
});

it("shows each Mac's pairing with its one control, and a paired Mac with no project left", async () => {
  const rows = {
    available: true,
    machines: [
      { host: "imac.local", state: "failed", step: "agent", reason: "imac.local didn't answer over SSH", key: null, done: [], started: 0 },
      { host: "old.local", state: "paired", version: "0.1.28", key: "k", done: [], started: 0 },
    ],
  };
  const call = backend(() => [card({ host: "air.local" }), card({ host: "imac.local" })], () => rows);
  const s = macsSection(call as never);
  stop = s.stop;
  await settle();
  const rowsShown = [...s.element.querySelectorAll(".macs li")];
  expect(rowsShown.map((r) => r.querySelector("strong")!.textContent)).toEqual(["air.local", "imac.local", "old.local"]);
  expect(rowsShown[0].querySelector("button.mac-pair")!.textContent).toBe("Keep agents connected");
  expect(rowsShown[1].querySelector(".mac-pairing")!.textContent).toBe("Couldn't start Yoke's node: imac.local didn't answer over SSH");
  expect(rowsShown[1].querySelector("button.mac-pair")).not.toBeNull();
  expect(rowsShown[2].querySelector(".mac-pairing")!.textContent).toBe("Agents stay connected");
  rowsShown[2].querySelector<HTMLButtonElement>("button.mac-unpair")!.click();
  await settle();
  expect(call).toHaveBeenCalledWith("machine_unpair", { host: "old.local" });
});

it("offers no pairing in a build that can't pair, and says why an action was refused", async () => {
  const quiet = macsSection(backend(() => [card({ host: "imac.local" })]) as never);
  await settle();
  expect(quiet.element.querySelector("button.mac-pair")).toBeNull();
  quiet.stop();
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "machine_pair") throw { kind: "stopped", message: "Everything is stopped. Resume to pair a Mac with Yoke's node." };
    return cmd === "machine_state" ? { available: true, machines: [] } : [card({ host: "imac.local" })];
  });
  const s = macsSection(call as never);
  stop = s.stop;
  await settle();
  s.element.querySelector<HTMLButtonElement>("button.mac-pair")!.click();
  await settle();
  await settle();
  expect(s.element.querySelector(".mac-action-error")!.textContent).toBe("Everything is stopped. Resume to pair a Mac with Yoke's node.");
});

it("follows a pairing every 2 seconds until it ends", async () => {
  vi.useFakeTimers();
  let rows = { available: true, machines: [{ host: "imac.local", state: "pairing", step: "copy", key: null, done: [], started: 0 }] };
  const call = backend(() => [card({ host: "imac.local" })], () => rows);
  const s = macsSection(call as never);
  stop = s.stop;
  await vi.advanceTimersByTimeAsync(0);
  expect(s.element.querySelector(".mac-pairing")!.textContent).toBe("Copying Yoke's node…");
  rows = { available: true, machines: [{ host: "imac.local", state: "paired", version: "1", key: "k", done: [], started: 0 }] as never };
  await vi.advanceTimersByTimeAsync(2_000);
  expect(s.element.querySelector(".mac-pairing")!.textContent).toBe("Agents stay connected");
  const reads = call.mock.calls.filter(([c]) => c === "machine_state").length;
  await vi.advanceTimersByTimeAsync(4_000);
  expect(call.mock.calls.filter(([c]) => c === "machine_state").length).toBe(reads);
});

it("updates from its row, keeps the last pairings when a read of them fails, and names a refusal under its own Mac", async () => {
  let rows: unknown = { available: true, machines: [{ host: "imac.local", state: "needs_update", version: "2", key: "k", done: [], started: 0 }] };
  let refuse = false;
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "machine_update" && refuse) throw "imac.local is already being paired or updated.";
    if (cmd === "machine_state") {
      if (rows === null) throw new Error("unreadable");
      return rows;
    }
    return cmd === "kitchens_overview" ? [card({ host: "air.local" }), card({ host: "imac.local" })] : null;
  });
  const s = macsSection(call as never);
  stop = s.stop;
  await settle();
  const imac = () => [...s.element.querySelectorAll(".macs li")].find((r) => r.querySelector("strong")!.textContent === "imac.local")!;
  imac().querySelector<HTMLButtonElement>("button.mac-update")!.click();
  await settle();
  expect(call).toHaveBeenCalledWith("machine_update", { host: "imac.local" });
  rows = null;
  refuse = true;
  imac().querySelector<HTMLButtonElement>("button.mac-update")!.click();
  await settle();
  await settle();
  expect(imac().querySelector(".mac-pairing")!.textContent).toBe("imac.local needs Yoke's node updated");
  expect(imac().querySelector(".mac-action-error")!.textContent).toBe("imac.local is already being paired or updated.");
  expect(s.element.querySelectorAll(".mac-action-error")).toHaveLength(1);
});

it("reads again after an action that came while a read was on its way", async () => {
  vi.useFakeTimers();
  const kitchens: ((c: KitchenCard[]) => void)[] = [];
  let paired = false;
  const call = vi.fn((cmd: string) => {
    if (cmd === "kitchens_overview") return new Promise<KitchenCard[]>((r) => kitchens.push(r));
    if (cmd === "machine_pair") { paired = true; return Promise.resolve(null); }
    return Promise.resolve({ available: true, machines: paired ? [{ host: "imac.local", state: "pairing", step: "key", key: null, done: [], started: 0 }] : [] });
  });
  const s = macsSection(call as never);
  stop = s.stop;
  kitchens.shift()!([card({ host: "imac.local" })]);
  await vi.advanceTimersByTimeAsync(0);
  // The 10-second read is on its way when the person presses the control.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(kitchens).toHaveLength(1);
  s.element.querySelector<HTMLButtonElement>("button.mac-pair")!.click();
  await vi.advanceTimersByTimeAsync(0);
  kitchens.shift()!([card({ host: "imac.local" })]);
  await vi.advanceTimersByTimeAsync(0);
  // That read began before the press; the one it leaves behind sees the pairing.
  expect(kitchens).toHaveLength(1);
  kitchens.shift()!([card({ host: "imac.local" })]);
  await vi.advanceTimersByTimeAsync(0);
  expect(s.element.querySelector(".mac-pairing")?.textContent).toBe("Reading this Mac's node key…");
});
