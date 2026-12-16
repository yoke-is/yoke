// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ role: "host" as string, status: new Map<string, unknown>(), projects: [] as { id: string; kitchen: { host: string; name: string } }[] }));
const call = vi.hoisted(() => vi.fn());
vi.mock("../app", () => ({ call, refreshProject: vi.fn(), render: vi.fn(), state }));
vi.mock("../stop", () => ({ stop: { state: null } }));
const { limitBar, refreshLimits, setLastMove, setLimitAccounts } = await import("./limitBanner");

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

  it("offers Move paused agents when another account has room, and runs the move once per press", async () => {
    state.role = "host";
    const work = { ...main, id: "w", label: "Work", dir: "/acc/w", meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 5 }] } };
    setLimitAccounts([main, work]);
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    const bar = limitBar(NOW * 1000)!;
    const btn = bar.querySelector("button")!;
    expect(btn.textContent).toBe("Move paused agents");
    call.mockResolvedValue([]);
    btn.click();
    btn.click();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("agent_move_paused");
    setLimitAccounts([main]);
    expect(limitBar(NOW * 1000)!.querySelector("button")).toBeNull();
    state.status.clear();
  });

  it("offers Move back for the latest move, on its own bar or under another banner, once per press", () => {
    state.role = "host";
    call.mockReset();
    call.mockResolvedValue({ state: "moved" });
    setLimitAccounts([{ ...main, meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 50 }] } }]);
    setLastMove({ at: NOW - 60, project: "p1", cook: "eng", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" });
    const bar = limitBar(NOW * 1000)!;
    expect(bar.getAttribute("role")).toBeNull();
    expect(bar.textContent).toContain("Yoke moved eng from “Main” to “Work”");
    expect(live().textContent).toContain("Yoke moved eng from “Main” to “Work”");
    const back = [...bar.querySelectorAll("button")].find((b) => b.textContent === "Move back")!;
    back.click();
    back.click();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("agent_move_back", { project: "p1", cook: "eng" });
    setLimitAccounts([main]);
    const both = limitBar(NOW * 1000)!;
    expect(both.className).toBe("limit-bar limit-danger");
    expect(both.textContent).toContain("Yoke moved eng");
    setLastMove(null);
    expect(limitBar(NOW * 1000)!.textContent).not.toContain("Yoke moved");
  });
});

describe("a failed move", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const work = { ...main, id: "w", label: "Work", dir: "/acc/w", meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 5 }] } };

  it("says why under the button, for Move paused agents and for Move back alike", async () => {
    state.role = "host";
    setLimitAccounts([main, work]);
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    setLastMove(null);
    call.mockReset();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_move_paused") throw { kind: "failed", message: "command failed: Yoke couldn't move the agent: eng stays paused on \"Main\": its replacement couldn't start (no folder)." };
      if (cmd === "agent_move_back") throw { kind: "failed", message: "command failed: kitchen: exit status 2\nstack trace" };
      if (cmd === "accounts_list") return [main, work];
      return null;
    });
    limitBar(NOW * 1000)!.querySelector<HTMLButtonElement>(".limit-move")!.click();
    await flush();
    const why = limitBar(NOW * 1000)!.querySelector(".limit-problem")!;
    expect(why.textContent).toBe("Yoke couldn't move the agent: eng stays paused on \"Main\": its replacement couldn't start (no folder).");
    expect(live().textContent).toContain(why.textContent!);

    setLastMove({ at: NOW - 60, project: "p1", cook: "eng", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" });
    [...limitBar(NOW * 1000)!.querySelectorAll("button")].find((b) => b.textContent === "Move back")!.click();
    await flush();
    // Raw output never reaches the banner.
    expect(limitBar(NOW * 1000)!.querySelector(".limit-problem")!.textContent).toBe("Yoke couldn't move the agent. Look at the agent in its project, then try again.");

    // A press that works clears the last one's reason.
    call.mockImplementation(async (cmd: string) => (cmd === "accounts_list" ? [main, work] : cmd === "agent_last_move" ? { last: null, held: [] } : []));
    limitBar(NOW * 1000)!.querySelector<HTMLButtonElement>(".limit-move")!.click();
    await flush();
    expect(limitBar(NOW * 1000)!.querySelector(".limit-problem")).toBeNull();
    state.status.clear();
    setLastMove(null);
  });

  it("announces a logged handoff failure once even when no agent is paused", async () => {
    state.role = "host";
    state.status.clear();
    call.mockReset();
    const detail = "The handover to eng-moved could not be confirmed. Check its queued work.";
    call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [] : {
      last: null, held: [],
      failures: [
        { at: NOW - 60, detail },
        { at: NOW - 120, detail },
        { at: NOW - 24 * 3600 - 1, detail: "An older handoff failed." },
      ],
    });
    await refreshLimits();
    const bar = limitBar(NOW * 1000)!;
    expect(bar.className).toBe("limit-bar limit-danger");
    expect([...bar.querySelectorAll(".limit-problem")].map((p) => p.textContent)).toEqual([detail]);
    expect(live().textContent).toBe(detail);
    expect(limitBar((NOW + 24 * 3600) * 1000)).toBeNull();
    expect(live().textContent).toBe("");
    call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [] : { last: null, held: [] });
    await refreshLimits();
    expect(limitBar(NOW * 1000)).toBeNull();
  });

  it("shows one detail when a manual move fails and the same handoff is logged", async () => {
    state.role = "host";
    const now = Date.now();
    const detail = "The handover to eng-moved could not be confirmed. Check its queued work.";
    setLimitAccounts([main, work]);
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    call.mockReset();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_move_paused") {
        throw { kind: "failed", message: `command failed: Yoke couldn't move the agent: The ticket handover needs attention. ${detail}` };
      }
      return cmd === "accounts_list" ? [main, work] : { last: null, held: [], failures: [{ at: Math.floor(now / 1000), detail }] };
    });
    try {
      limitBar(now)!.querySelector<HTMLButtonElement>(".limit-move")!.click();
      await flush();
      expect([...limitBar(now)!.querySelectorAll(".limit-problem")].map((p) => p.textContent)).toEqual([detail]);
    } finally {
      state.status.clear();
      call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [] : { last: null, held: [] });
      await refreshLimits();
    }
  });
});

describe("agents Yoke holds", () => {
  it("reads them with the last move, and the banner stops saying Yoke is moving them", async () => {
    state.role = "host";
    const work = { ...main, id: "w", label: "Work", dir: "/acc/w", meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 5 }] } };
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    call.mockReset();
    call.mockImplementation(async (cmd: string) => (cmd === "accounts_list" ? [main, work] : cmd === "agent_last_move" ? { last: null, held: [{ project: "p1", cook: "eng" }] } : null));
    await refreshLimits();
    const text = limitBar(NOW * 1000)!.textContent!;
    expect(text).not.toContain("Yoke is moving");
    expect(text).toContain("press Move paused agents");
    state.status.clear();
    setLastMove(null);
  });
});

describe("the failure line", () => {
  it("stays while a limit-paused agent is left, and goes once neither one nor a move to undo is", async () => {
    state.role = "host";
    const work = { ...main, id: "w", label: "Work", dir: "/acc/w", meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: 5 }] } };
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    setLastMove(null);
    call.mockReset();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_move_paused") throw { kind: "failed", message: "command failed: Yoke couldn't move the agent: eng isn't your agent." };
      if (cmd === "accounts_list") return [main, work];
      if (cmd === "agent_last_move") return { last: null, held: [] };
      return null;
    });
    setLimitAccounts([main, work]);
    limitBar(Date.now())!.querySelector<HTMLButtonElement>(".limit-move")!.click();
    await new Promise((r) => setTimeout(r, 0));
    await refreshLimits();
    expect(limitBar(Date.now())!.querySelector(".limit-problem")!.textContent).toBe("Yoke couldn't move the agent: eng isn't your agent.");
    // The agent resumed elsewhere and there is no move to undo: the line goes with the bar.
    state.status.clear();
    await refreshLimits();
    expect(limitBar(Date.now())).toBeNull();
  });
});
