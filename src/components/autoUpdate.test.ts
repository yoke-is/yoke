// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Outcome } from "../updateLogic";
import type { UpdateSafety } from "../updateSafetyLogic";
const call = vi.fn(async (cmd: string) => cmd === "app_version" ? "0.1.11" : cmd === "update_schedule" ? { e2e_restart_ms: null } : null);
vi.mock("../app", () => ({ call, render: vi.fn() }));
let ready: (event: { payload: Outcome }) => void;
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (_event: string, callback: typeof ready) => { ready = callback; return () => {}; }) }));
let mod: typeof import("./versionLabel");
let safe: UpdateSafety;
let saved: Map<string, string>;
const restarts = () => call.mock.calls.filter(([cmd]) => cmd === "update_restart");
async function start() {
  mod = await import("./versionLabel");
  await mod.startUpdates(() => safe);
  ready({ payload: { kind: "ready", version: "0.2.0" } });
  document.body.replaceChildren(mod.updatePrompt()!);
}
function check(value: boolean) {
  const box = document.querySelector<HTMLInputElement>('.update-auto input')!;
  box.checked = value; box.dispatchEvent(new Event("change"));
}
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers(); call.mockClear();
  safe = { draft: false, recording: false, dialog: false, replying: false, editing: false, focused: true };
  saved = new Map();
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) });
});
afterEach(() => { mod?.stopUpdates(); document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("automatic update", () => {
  it("offers an amber Update now, a close X and an unchecked preference, without Later", async () => {
    await start();
    expect([...document.querySelectorAll("button")].map(b => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Close", "Update now"]);
    expect(document.querySelector('.actions .primary')!.textContent).toBe("Update now");
    expect(document.querySelector<HTMLInputElement>('.update-auto input')!.checked).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(restarts()).toHaveLength(0);
  });
  it("keeps the choice after closing and restarts once at the first safe tick", async () => {
    await start(); check(true); safe.draft = true;
    document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    expect(mod.updatePrompt()).toBeNull();
    expect(saved.get(mod.AUTO_RESTART_KEY)).toBe("true");
    await vi.advanceTimersByTimeAsync(31_000); expect(restarts()).toHaveLength(0);
    safe.draft = false;
    await vi.advanceTimersByTimeAsync(1000); expect(restarts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000); expect(restarts()).toHaveLength(1);
  });
  it("resets the idle period on person input and honors unchecking", async () => {
    await start(); check(true);
    await vi.advanceTimersByTimeAsync(20_000);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await vi.advanceTimersByTimeAsync(29_000); expect(restarts()).toHaveLength(0);
    check(false);
    await vi.advanceTimersByTimeAsync(60_000); expect(restarts()).toHaveLength(0);
    expect(saved.get(mod.AUTO_RESTART_KEY)).toBe("false");
  });
  it("gives a returning person a fresh idle period", async () => {
    await start(); check(true); safe.focused = false;
    await vi.advanceTimersByTimeAsync(40_000); expect(restarts()).toHaveLength(0);
    safe.focused = true; window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(29_000); expect(restarts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000); expect(restarts()).toHaveLength(1);
  });
  it("does not mark an ordinary search input as an unsent draft", async () => {
    await start();
    const search = document.createElement("input"); search.type = "search"; search.value = "filter"; document.body.append(search);
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(search.hasAttribute("data-update-draft")).toBe(false);
  });
  it("reloads the saved preference but starts a fresh idle period", async () => {
    await start(); check(true); mod.stopUpdates(); vi.resetModules();
    await start();
    expect(document.querySelector<HTMLInputElement>('.update-auto input')!.checked).toBe(true);
    await vi.advanceTimersByTimeAsync(29_000); expect(restarts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000); expect(restarts()).toHaveLength(1);
  });
  it("lets an explicit Update now restart without opting in", async () => {
    await start(); safe.dialog = true; safe.recording = true;
    document.querySelector<HTMLButtonElement>('.actions .primary')!.click();
    await Promise.resolve(); expect(restarts()).toHaveLength(1);
  });
  it.each(["recording", "dialog", "replying", "editing"] as const)("rechecks %s on each tick", async key => {
    await start(); check(true); safe[key] = true;
    await vi.advanceTimersByTimeAsync(31_000); expect(restarts()).toHaveLength(0);
    safe[key] = false;
    await vi.advanceTimersByTimeAsync(1000); expect(restarts()).toHaveLength(1);
  });
});
