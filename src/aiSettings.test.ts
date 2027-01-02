// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { AI_STATUS_EVENT, aiSettings, type AiStatus } from "./aiSettings";
import type { Call } from "./settings";

vi.mock("./signin", () => ({ signedInPerson: () => ({ user_id: "user_ada" }) }));

const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const snapshot = (enabled = true, balance: number | null = 100_000_000): AiStatus => ({
  enabled, active: enabled && balance !== null && balance > 0, balance_units: balance, units_per_credit: 1_000_000,
  problem: balance === null ? "Credits are unavailable. Try again shortly." : null,
});
afterEach(() => vi.useRealTimers());

function mount(handler: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const call = vi.fn(handler);
  const section = aiSettings(call as Call);
  document.body.append(section.element);
  const box = () => section.element.querySelector<HTMLInputElement>('[role="switch"]')!;
  const balance = () => section.element.querySelector('[aria-label="Credit balance"]')!.textContent;
  const close = () => { section.dispose(); section.element.remove(); };
  return { ...section, call, box, balance, close };
}

describe("AI Enabled in Settings", () => {
  it("starts on from the core, shows fractional credits, saves Off and preserves it across refresh", async () => {
    let enabled = true;
    const view = mount(async (cmd, args) => {
      if (cmd === "set_ai_enabled") { enabled = !!args?.on; return enabled; }
      return snapshot(enabled, 99_500_000);
    });
    try {
      await flush();
      expect(view.box().checked).toBe(true);
      expect(view.balance()).toBe("99.5 credits");
      expect(view.element.textContent).toContain("1 credit = $0.01");
      view.box().click();
      await flush();
      expect(view.call).toHaveBeenCalledWith("set_ai_enabled", { on: false });
      expect(view.box().checked).toBe(false);
      expect(view.element.textContent).toContain("off on this Mac");
      const refresh = [...view.element.querySelectorAll('button')].find((b) => b.textContent === 'Refresh balance')!;
      refresh.click(); await flush();
      expect(view.box().checked).toBe(false);
    } finally { view.close(); }
  });

  it("opens the page to verify an email address only when credits wait for one", async () => {
    const verify_email_url = "https://yoke.is/sign-in/verify-email";
    let offline = false;
    let status: AiStatus = { ...snapshot(true, null), problem: "words from the core", verify_email_url };
    const view = mount(async (cmd) => { if (cmd === "open_url") throw new Error("no browser"); if (offline) throw new Error("offline"); return status; });
    const button = (name: string) => [...view.element.querySelectorAll("button")].find((b) => b.textContent === name);
    try {
      await flush();
      expect(view.element.textContent).toContain("To use credits, verify your email address.");
      button("Verify email address")!.click();
      await flush();
      expect(view.call).toHaveBeenCalledWith("open_url", { url: "https://yoke.is/sign-in/verify-email#user_ada" });
      expect(view.element.textContent).toContain(`Go to ${verify_email_url} in your browser.`);
      // A failed read says so, rather than what the last one found.
      offline = true;
      button("Refresh balance")!.click();
      await flush();
      expect(view.element.textContent).toContain("Can't read your credits. Try again shortly.");
      expect(button("Verify email address")).toBeUndefined();
      offline = false;
      status = snapshot(true);
      button("Refresh balance")!.click();
      await flush();
      expect(button("Verify email address")).toBeUndefined();
    } finally { view.close(); }
  });

  it("announces an AI Enabled switch with its new status, then the status read after it", async () => {
    const heard = vi.fn();
    const view = mount(async (cmd, args) => (cmd === "set_ai_enabled" ? !!args?.on : snapshot(true)));
    try {
      await flush();
      document.addEventListener(AI_STATUS_EVENT, heard);
      view.box().click();
      await flush();
      const details = heard.mock.calls.map(([e]) => (e as CustomEvent).detail);
      expect(details).toHaveLength(2);
      expect(details[0].enabled).toBe(false);
      expect(details[1]).toEqual(snapshot(true));
    } finally { view.close(); document.removeEventListener(AI_STATUS_EVENT, heard); }
  });

  it("pauses at zero and resumes when credits return, except for manual Off", async () => {
    vi.useFakeTimers();
    let balance = 0;
    let enabled = true;
    const view = mount(async () => snapshot(enabled, balance));
    try {
      await flush();
      expect(view.box().checked).toBe(true);
      expect(view.box().disabled).toBe(false);
      expect(view.balance()).toBe("0 credits");
      expect(view.element.textContent).toContain("no credits left");
      balance = 50_000;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(view.balance()).toBe("0.05 credits");
      expect(view.box().checked).toBe(true);
      enabled = false;
      balance = 0;
      await vi.advanceTimersByTimeAsync(30_000);
      balance = 100_000_000;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(view.box().checked).toBe(false);
      expect(view.box().disabled).toBe(false);
    } finally { view.close(); }
    const calls = view.call.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(view.call).toHaveBeenCalledTimes(calls);
  });

  it("never substitutes a fake free balance after sign-out or a failed read", async () => {
    let fail = false;
    const view = mount(async () => { if (fail) throw Error('private transport error'); return snapshot(true, null); });
    try {
      await flush();
      expect(view.balance()).toBe("Credit balance unavailable");
      expect(view.box().checked).toBe(true);
      expect(view.box().disabled).toBe(false);
      fail = true;
      view.element.querySelector('button')!.click(); await flush();
      expect(view.balance()).toBe("Credit balance unavailable");
      expect(view.element.textContent).not.toContain("private transport");
      expect(view.element.textContent).not.toContain("100 credits");
    } finally { view.close(); }
  });

  it("keeps the saved choice after a rejected write and ignores an older read finishing after a save", async () => {
    vi.useFakeTimers();
    let resolveOld!: (s: AiStatus) => void;
    let reads = 0;
    let enabled = true;
    let reject = true;
    const view = mount(async (cmd, args) => {
      if (cmd === 'set_ai_enabled') { if (reject) throw Error('write failed'); enabled = !!args?.on; return enabled; }
      if (++reads === 3) return new Promise<AiStatus>((resolve) => { resolveOld = resolve; });
      return snapshot(enabled);
    });
    try {
      await flush();
      view.box().click(); await flush();
      expect(view.box().checked).toBe(true);
      expect(view.element.textContent).toContain("Couldn't save");
      await vi.advanceTimersByTimeAsync(30_000);
      reject = false;
      view.box().click(); await flush();
      expect(view.box().checked).toBe(false);
      resolveOld(snapshot(true)); await flush();
      expect(view.box().checked).toBe(false);
    } finally { view.close(); }
  });

  it("lets people choose Off while credits are unavailable, retaining the saved choice after a failed refresh", async () => {
    let enabled = true;
    let failRead = false;
    const view = mount(async (cmd, args) => {
      if (cmd === 'set_ai_enabled') { enabled = !!args?.on; failRead = true; return enabled; }
      if (failRead) throw Error('read unavailable');
      return snapshot(enabled, null);
    });
    try {
      await flush();
      expect(view.box().disabled).toBe(false);
      view.box().click(); await flush();
      expect(view.call).toHaveBeenCalledWith('set_ai_enabled', { on: false });
      expect(view.box().checked).toBe(false);
      expect(view.element.textContent).toContain('off on this Mac');
      failRead = false;
      view.element.querySelector('button')!.click(); await flush();
      expect(view.element.textContent).not.toContain("Can't read your credits");
      expect(view.box().checked).toBe(false);
    } finally { view.close(); }
  });

  it("discards reads that finish after Settings closes", async () => {
    let resolve!: (s: AiStatus) => void;
    const view = mount(async () => new Promise<AiStatus>((r) => { resolve = r; }));
    view.close();
    resolve(snapshot()); await flush();
    expect(view.box().checked).toBe(false);
    expect(view.balance()).toBe("Credit balance unavailable");
  });
});

it("announces AI Enabled as it reads and saves it, so Read aloud follows the switch", async () => {
  let enabled = true;
  const seen: boolean[] = [];
  const listen = (e: Event) => seen.push((e as CustomEvent<AiStatus>).detail.enabled);
  document.addEventListener(AI_STATUS_EVENT, listen);
  const view = mount(async (cmd, args) => {
    if (cmd === "set_ai_enabled") { enabled = !!args?.on; return enabled; }
    return snapshot(enabled);
  });
  try {
    await flush();
    expect(seen).toEqual([true]);
    view.box().click();
    await flush();
    expect(seen.slice(0, 2)).toEqual([true, false]);
  } finally {
    view.close();
    document.removeEventListener(AI_STATUS_EVENT, listen);
  }
});
