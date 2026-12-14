// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ role: "host" as string }));
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn(), state }));
vi.mock("../stop", () => ({ stop: { state: null } }));
const { limitBar, setLimitAccounts } = await import("./limitBanner");

const NOW = 1_000_000;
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
    expect(bar.getAttribute("role")).toBe("alert");
    expect(bar.textContent).toContain("Yoke will stop working soon");
    state.role = "guest";
    expect(limitBar(NOW * 1000)).toBeNull();
  });

  it("is a polite status at 80%, and gone below it", () => {
    state.role = "host";
    setLimitAccounts([{ ...main, meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 82 }] } }]);
    expect(limitBar(NOW * 1000)!.getAttribute("role")).toBe("status");
    setLimitAccounts([{ ...main, meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 50 }] } }]);
    expect(limitBar(NOW * 1000)).toBeNull();
  });
});
