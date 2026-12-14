// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ role: "host" as string, status: new Map<string, unknown>(), projects: [] as { id: string; kitchen: { host: string; name: string } }[] }));
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn(), state }));
vi.mock("../stop", () => ({ stop: { state: null } }));
const { limitBar, setLimitAccounts } = await import("./limitBanner");

const NOW = 1_000_000;
const live = () => document.querySelector<HTMLElement>(".limit-live")!;
const main = {
  id: "claude-default", provider: "claude" as const, label: "Main", dir: "", expected_email: null, logged_in: true, email: null, warning: null, tap: true, pending: false,
  meter: { windows: [{ name: "5h", used_percent: 96, resets_at: NOW + 3600 }], plan: null, as_of: NOW, source: "kitchen" as const },
};

describe("limitBar", () => {
  it("shows a red alert for a host near its limit, and nothing for a guest", () => {
    state.role = "host";
    setLimitAccounts([main]);
    const bar = limitBar(NOW * 1000)!;
    expect(bar.className).toBe("limit-bar limit-danger");
    expect(live().getAttribute("aria-live")).toBe("assertive");
    expect(bar.textContent).toContain("Yoke will stop working soon");
    state.role = "guest";
    expect(limitBar(NOW * 1000)).toBeNull();
  });

  it("is a polite status at 80%, and gone below it", () => {
    state.role = "host";
    setLimitAccounts([{ ...main, meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 82 }] } }]);
    expect(limitBar(NOW * 1000)).not.toBeNull();
    expect(live().getAttribute("aria-live")).toBe("assertive");
    setLimitAccounts([{ ...main, meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 50 }] } }]);
    expect(limitBar(NOW * 1000)).toBeNull();
    expect(live().textContent).toBe("");
  });

  it("tells a screen reader once: redraws and the minute countdown leave the live region alone", () => {
    state.role = "host";
    setLimitAccounts([main]);
    const bar = limitBar(NOW * 1000)!;
    expect(bar.getAttribute("role")).toBeNull();
    const region = live();
    expect(region.textContent).toMatch(/^Claude account “Main” is at 96% of its 5-hour limit\./);
    expect(region.textContent).not.toContain("resets in");
    const changes: MutationRecord[] = [];
    const seen = new MutationObserver((m) => changes.push(...m));
    seen.observe(region, { childList: true, characterData: true, subtree: true, attributes: true });
    limitBar(NOW * 1000);
    limitBar((NOW + 120) * 1000);
    expect(limitBar((NOW + 120) * 1000)!.textContent).toContain("resets in 58m");
    expect(seen.takeRecords().concat(changes)).toEqual([]);
    setLimitAccounts([{ ...main, meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 98 }] } }]);
    limitBar((NOW + 120) * 1000);
    expect(live()).toBe(region);
    expect(region.textContent).toContain("is at 98%");
  });

  it("a limit pause in any project's status outranks the usage banner", () => {
    state.role = "host";
    setLimitAccounts([{ ...main, meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 82 }] } }]);
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    const bar = limitBar(NOW * 1000)!;
    expect(bar.className).toBe("limit-bar limit-danger");
    expect(bar.textContent).toMatch(/^Agents paused: “Main” hit its limit\./);
    state.projects = [{ id: "p1", kitchen: { host: "mini", name: "k" } }];
    expect(limitBar(NOW * 1000)!.textContent).toMatch(/^Agents paused: “The Claude login on mini” hit its limit\./);
    state.projects = [];
    state.status.clear();
  });
});
