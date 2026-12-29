// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ role: "host" as string, loaded: false, status: new Map<string, unknown>(), projects: [] as { id: string; name?: string; kitchen: { host: string; name: string } }[] }));
const call = vi.hoisted(() => vi.fn());
const setMode = vi.hoisted(() => vi.fn());
const focusSettingsSection = vi.hoisted(() => vi.fn());
const stop = vi.hoisted(() => ({ state: null as { stopped: boolean } | null }));
vi.mock("../app", () => ({ call, refreshProject: vi.fn(), render: vi.fn(), setMode, state }));
vi.mock("../settings", () => ({ focusSettingsSection }));
vi.mock("../stop", () => ({ stop }));
type Modules = typeof import("./limitBanner") & typeof import("./bannerClose") & typeof import("../accounts") & typeof import("../dom") & { agents: typeof import("../agents").agents };
let limitBar: Modules["limitBar"], refreshLimits: Modules["refreshLimits"], setLastMove: Modules["setLastMove"], setLimitAccounts: Modules["setLimitAccounts"];
let setLimitAccountsFromSettings: Modules["setLimitAccountsFromSettings"], setLimitSwitchAt: Modules["setLimitSwitchAt"], setLimitMovePaused: Modules["setLimitMovePaused"], resetClosedBanners: Modules["resetClosedBanners"];
let beginAccountsRead: Modules["beginAccountsRead"], keepingFocus: Modules["keepingFocus"], agents: Modules["agents"];

// limitBanner and bannerClose keep their state in module variables, so each test loads them anew
// on an empty page and storage: no test depends on what an earlier one left behind.
beforeEach(async () => {
  vi.useRealTimers();
  vi.resetModules();
  document.body.replaceChildren();
  localStorage.clear();
  Object.assign(state, { role: "host", loaded: false, projects: [] });
  state.status.clear();
  stop.state = null;
  for (const mock of [call, setMode, focusSettingsSection]) mock.mockReset();
  ({ limitBar, refreshLimits, setLastMove, setLimitAccounts, setLimitAccountsFromSettings, setLimitSwitchAt, setLimitMovePaused } = await import("./limitBanner"));
  ({ resetClosedBanners } = await import("./bannerClose"));
  ({ beginAccountsRead } = await import("../accounts"));
  ({ keepingFocus } = await import("../dom"));
  ({ agents } = await import("../agents"));
});

const NOW = 1_000_000;
const live = () => document.querySelector<HTMLElement>(".limit-live")!;
const main = {
  id: "claude-default", provider: "claude" as const, label: "Main", dir: "", expected_email: null, logged_in: true, email: null, warning: null, tap: true, pending: false,
  meter: { windows: [{ name: "5h", used_percent: 96, resets_at: NOW + 3600 }], plan: null, as_of: NOW, source: "kitchen" as const },
};
const reading = (percent: number) => ({ ...main, meter: { ...main.meter, windows: [{ ...main.meter.windows[0], used_percent: percent }] } });
const work = { ...reading(5), id: "w", label: "Work", dir: "/acc/w" };
const chip = (bar: ParentNode) => bar.querySelector<HTMLButtonElement>(".limit-chip")!;
const details = (bar: ParentNode) => bar.querySelector<HTMLElement>("#limit-details")!;

describe("limitBar", () => {
  it("names a signed-out account at the top and opens Settings → Accounts", () => {
    const out = { ...work, logged_in: false, sign_in: "out" as const, label: "DROdio AmForge" };
    setLimitAccounts([reading(5), out]);
    const bar = limitBar(NOW * 1000)!;
    expect(bar.classList.contains("limit-danger")).toBe(true);
    expect(bar.querySelector(".limit-signed-out")?.textContent).toContain("Claude account “DROdio AmForge” is signed out and needs to sign in again.");
    expect(live().textContent).toContain("is signed out");
    bar.querySelector<HTMLButtonElement>(".signed-out-open")!.click();
    expect(setMode).toHaveBeenCalledWith({ kind: "settings" });
    expect(focusSettingsSection).toHaveBeenCalledWith("Accounts");
    setLimitAccounts([reading(5), { ...out, logged_in: false, sign_in: "unchecked" as const }]);
    expect(limitBar(NOW * 1000)).toBeNull();
  });

  it("shows a collapsed red chip for a host near its limit, and nothing for a guest", () => {
    state.role = "host";
    setLimitAccounts([main]);
    const bar = limitBar(NOW * 1000)!;
    expect(chip(bar).classList.contains("limit-danger")).toBe(true);
    expect(chip(bar).textContent).toMatch(/1.*account.*near limit/i);
    expect(chip(bar).getAttribute("aria-expanded")).toBe("false");
    expect(chip(bar).getAttribute("aria-controls")).toBe(details(bar).id);
    expect(details(bar).hidden).toBe(true);
    expect(live().getAttribute("aria-live")).toBe("assertive");
    state.role = "guest";
    expect(limitBar(NOW * 1000)).toBeNull();
    expect(live().textContent).toBe("");
  });

  it.each([[80, "info"], [90, "warn"], [95, "danger"]] as const)("colors the chip and details at %i%%", (percent, tone) => {
    state.role = "host";
    setLimitAccounts([reading(percent)]);
    const bar = limitBar(NOW * 1000)!;
    expect(chip(bar).classList.contains(`limit-${tone}`)).toBe(true);
    expect(details(bar).classList.contains(`limit-${tone}`)).toBe(true);
  });

  it("clears the banner and live status below 80%", () => {
    state.role = "host";
    setLimitAccounts([reading(80)]);
    expect(limitBar(NOW * 1000)).not.toBeNull();
    setLimitAccounts([reading(79)]);
    expect(limitBar(NOW * 1000)).toBeNull();
    expect(live().textContent).toBe("");
  });

  it.each([
    {
      when: "with a signed-in Claude spare",
      spareSignedIn: true,
      count: "2 of 4 accounts near limit",
      room: "1 Claude account has room",
      plan: "Move eligible Claude agents to Work one at a time.",
      action: "What you can do · To give agents more room, add another Claude account in Settings → Accounts. This Claude account’s 5-hour limit resets in 1h.",
    },
    {
      when: "with only a Codex spare signed in",
      spareSignedIn: false,
      count: "2 of 3 accounts near limit",
      room: "No other Claude account has room",
      plan: "Keep Claude agents on their current accounts.",
      action: "What you can do · Add another Claude account in Settings → Accounts, or wait for this Claude account’s limit to reset. This Claude account’s 5-hour limit resets in 1h.",
    },
  ])("shows the higher warning and Claude hand-off advice $when", ({ spareSignedIn, count, room, plan, action }) => {
    state.role = "host";
    setLimitSwitchAt(90);
    setLimitAccounts([
      reading(91),
      { ...reading(96), id: "codex-pro", provider: "codex", label: "Codex Pro" },
      { ...reading(2), id: "codex-spare", provider: "codex", label: "Codex Spare" },
      { ...work, logged_in: spareSignedIn },
    ]);
    try {
      const button = chip(limitBar(NOW * 1000)!);
      expect(button.classList.contains("limit-danger")).toBe(true);
      expect(button.textContent).toBe(count);
      button.click();

      const panel = details(limitBar(NOW * 1000)!);
      expect(panel.hidden).toBe(false);
      expect(panel.textContent).toContain(room);
      expect(panel.textContent).toContain(plan);
      expect(panel.textContent).toContain(action);
      expect(panel.textContent).toContain("Codex account “Codex Pro” is at 96% of its 5-hour limit.");
      expect(panel.textContent).toContain("Main is at 91% of its 5-hour limit.");
    } finally {
      setLimitAccounts([]);
      limitBar(NOW * 1000);
    }
  });

  it("doesn't say there is nothing to do while an agent on the account waits for the person", async () => {
    state.role = "host";
    setLimitSwitchAt(90);
    const agent = (how: string, account: string) => ({ project: "p", cook: `${how}-${account}`, account, how });
    const plan = [agent("held", "w"), agent("replaced", "claude-default")];
    let answer = (_: typeof plan) => {};
    let read = new Promise<typeof plan>((ok) => (answer = ok));
    call.mockImplementation(async (cmd: string) => (cmd === "accounts_list" ? [reading(91), work] : cmd === "agent_move_plan" ? read : null));
    const said = () => details(limitBar(NOW * 1000)!).querySelector(".limit-plan")!.textContent;
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    try {
      const first = refreshLimits();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("agent_move_plan"));
      // Whether anything waits for the person isn't known until the plan is read.
      expect(said()).toContain("What you can do · To give agents more room");
      expect(live().textContent).not.toContain("You don’t need to do anything");
      answer([...plan]);
      await first;
      expect(said()).toContain("What you can do · You don’t need to do anything.");
      read = Promise.resolve([...plan, agent("held", "claude-default")]);
      await refreshLimits();
      expect(said()).toContain("What you can do · If an agent waiting for you pauses on its limit, press Move paused agents. To give agents more room, add another Claude account");
      expect(live().textContent).toContain("What you can do. If an agent waiting for you pauses");
      expect(live().textContent).not.toContain("You don’t need to do anything");
    } finally {
      vi.mocked(Date.now).mockRestore();
      setLimitAccounts([]);
      limitBar(NOW * 1000);
    }
  });

  it("keeps the keyboard on the step's Settings link while the countdown runs, and says nothing new", () => {
    state.role = "host";
    setLimitSwitchAt(90);
    setLimitAccounts([main]);
    const root = document.body.appendChild(document.createElement("div"));
    const draw = (sec: number) => keepingFocus(() => root.replaceChildren(limitBar((NOW + sec) * 1000)!));
    const link = () => details(root).querySelector<HTMLElement>(".limit-plan .settings-link")!;
    try {
      draw(0);
      chip(root).click();
      draw(0);
      link().focus();
      const said = live().textContent;
      expect(said).toContain("Add another Claude account in Settings → Accounts");
      draw(120);
      expect(details(root).textContent).toContain("resets in 58m.");
      expect(document.activeElement).toBe(link());
      expect(live().textContent).toBe(said);
    } finally {
      chip(root).click();
      setLimitAccounts([]);
      limitBar(NOW * 1000);
      root.remove();
    }
  });

  it("opens the details, preserves focus on redraws, and opens Accounts", () => {
    state.role = "host";
    setLimitSwitchAt(90);
    setLimitAccounts([main]);
    const root = document.body.appendChild(document.createElement("div"));
    const draw = () => keepingFocus(() => {
      const bar = limitBar(NOW * 1000);
      if (bar) root.replaceChildren(bar);
      else root.replaceChildren();
    });
    try {
      draw();
      chip(root).focus();
      chip(root).click();
      draw();
      expect(chip(root).getAttribute("aria-expanded")).toBe("true");
      expect(details(root).hidden).toBe(false);
      expect(details(root).textContent).toContain("What Yoke will do");
      expect(details(root).textContent).toContain("What you can do");
      expect(document.activeElement).toBe(chip(root));

      details(root).querySelector("button")!.focus();
      draw();
      const settings = details(root).querySelector("button")!;
      expect(document.activeElement).toBe(settings);
      settings.click();
      expect(setMode).toHaveBeenCalledWith({ kind: "settings" });
      expect(focusSettingsSection).toHaveBeenCalledWith("Accounts");

      state.status.set("p", { agents: [{ state: "paused", paused: "rate_limit: usage reached" }] });
      draw();
      expect(root.querySelector(".limit-chip")).toBeNull();
      expect(root.textContent).toContain("Agents paused");
      state.status.clear();
      draw();
      expect(chip(root).getAttribute("aria-expanded")).toBe("true");

      state.status.set("p", { agents: [{ state: "paused", paused: "rate_limit: usage reached" }] });
      setLimitAccounts([reading(79)]);
      draw();
      setLimitAccounts([main]);
      state.status.clear();
      draw();
      expect(details(root).hidden).toBe(true);
    } finally {
      state.status.clear();
      root.remove();
    }
  });

  it("tells a screen reader once: redraws and the minute countdown leave the live region alone", () => {
    state.role = "host";
    setLimitAccounts([main]);
    const bar = limitBar(NOW * 1000)!;
    expect(bar.getAttribute("role")).toBeNull();
    const region = live();
    expect(region.textContent).toContain("is at 96% of its 5-hour limit");
    expect(region.textContent).not.toMatch(/resets in/i);
    const changes: MutationRecord[] = [];
    const seen = new MutationObserver((m) => changes.push(...m));
    seen.observe(region, { childList: true, characterData: true, subtree: true, attributes: true });
    limitBar(NOW * 1000);
    limitBar((NOW + 120) * 1000);
    expect(limitBar((NOW + 120) * 1000)!.textContent).toMatch(/resets in 58m/i);
    expect(seen.takeRecords().concat(changes)).toEqual([]);
    setLimitAccounts([reading(98)]);
    limitBar((NOW + 120) * 1000);
    expect(live()).toBe(region);
    expect(region.textContent).toContain("is at 98%");
  });

  it("a limit pause in any project's status outranks the usage banner", () => {
    state.role = "host";
    setLimitAccounts([reading(82)]);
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
    expect(limitBar(NOW * 1000)!.querySelector(".limit-move")).toBeNull();
    state.status.clear();
  });

  it("waits for Resume when Yoke is stopped even if another account has room", () => {
    state.role = "host";
    setLimitSwitchAt(90);
    setLimitAccounts([main, work]);
    state.status.set("p1", { agents: [{ name: "eng", state: "paused", paused: "rate_limit: monthly spend limit" }] });
    stop.state = { stopped: true };
    try {
      const bar = limitBar(NOW * 1000)!;
      expect(bar.textContent).toContain("Resume Yoke to move paused agents.");
      expect(bar.querySelector(".limit-move")).toBeNull();
    } finally {
      stop.state = null;
      state.status.clear();
    }
  });

  it("links to Usage limits to the left of Move back and offers dismissal on its right", () => {
    state.role = "host";
    setLimitAccounts([reading(50)]);
    setLastMove({ at: NOW, project: "p2", cook: "robin", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" });
    try {
      const row = limitBar(NOW * 1000)!.querySelector(".limit-moved")!;
      const [link, back, dismiss] = row.querySelectorAll("a, button");
      expect(link).toMatchObject({ tagName: "A", textContent: "Details" });
      expect(row.querySelector('a[aria-label="Usage limit details"]')).toBe(link);
      expect(back.textContent).toBe("Move back");
      expect(dismiss.getAttribute("aria-label")).toBe("Dismiss move notice");
      (link as HTMLElement).click();
      expect(setMode).toHaveBeenLastCalledWith({ kind: "settings" });
      expect(focusSettingsSection).toHaveBeenLastCalledWith("Usage limits");
    } finally {
      setLastMove(null);
    }
  });

  it("keeps a move dismissed on refresh while leaving usage warnings and later moves visible", async () => {
    state.role = "host";
    const move = { at: NOW, project: "p2", cook: "robin", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" };
    setLimitAccounts([main]);
    setLastMove(move);
    try {
      const bar = limitBar(NOW * 1000)!;
      const dismiss = bar.querySelector<HTMLButtonElement>('[aria-label="Dismiss move notice"]')!;
      expect(dismiss).not.toBeNull();
      dismiss.click();

      call.mockImplementation(async (command: string) => command === "accounts_list" ? [main] : { last: move, held: [] });
      await refreshLimits();
      const refreshed = limitBar(NOW * 1000)!;
      expect(chip(refreshed)).not.toBeNull();
      expect(refreshed.querySelector(".limit-moved")).toBeNull();
      expect(live().textContent).not.toContain("Yoke moved");

      // A later move shows, under the name the person gave that agent.
      agents.aliases = { p2: { finch: "Ada" } };
      setLastMove({ ...move, cook: "finch" });
      expect(limitBar(NOW * 1000)!.querySelector(".limit-moved")!.textContent).toContain("Yoke moved Ada from “Main”");
    } finally {
      agents.aliases = {};
      localStorage.removeItem("yoke.dismissed-limit-move");
      setLastMove(null);
    }
  });

  it("offers Move back for the latest move, on its own bar or under another banner, once per press", () => {
    state.role = "host";
    call.mockReset();
    // The core answers accounts_list with a list, which the refresh after the press reads.
    call.mockImplementation(async (cmd: string) => (cmd === "accounts_list" ? [reading(50)] : cmd === "agent_move_plan" ? [] : { state: "moved" }));
    setLimitAccounts([reading(50)]);
    setLastMove({ at: NOW - 60, project: "p1", cook: "eng", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" });
    state.projects = [{ id: "p1", name: "Yoke", kitchen: { host: "local", name: "k1" } }];
    const bar = limitBar(NOW * 1000)!;
    expect(bar.getAttribute("role")).toBeNull();
    // An agent with no name from the person goes by its project, never its kitchen name.
    expect(bar.textContent).toContain("Yoke moved an agent in Yoke from “Main” to “Work”");
    expect(bar.textContent).not.toContain("eng");
    expect(live().textContent).toContain("Yoke moved an agent in Yoke from “Main” to “Work”");
    const back = [...bar.querySelectorAll("button")].find((b) => b.textContent === "Move back")!;
    back.click();
    back.click();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("agent_move_back", { project: "p1", cook: "eng" });
    setLimitAccounts([main]);
    const both = limitBar(NOW * 1000)!;
    expect(chip(both).classList.contains("limit-danger")).toBe(true);
    expect(both.textContent).toContain("Yoke moved an agent in Yoke");
    setLastMove(null);
    state.projects = [];
    expect(limitBar(NOW * 1000)!.textContent).not.toContain("Yoke moved");
  });
});

describe("moving the lead back", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const said = "Yoke started moving the lead agent back to “Main”. Its conversation continues there once it resumes.";
  const lead = { at: NOW - 60, project: "p1", cook: "sous", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" };

  async function pressMoveBack(log: () => unknown): Promise<void> {
    state.role = "host";
    state.projects = [];
    setLimitAccounts([main, work]);
    state.status.set("p1", { kitchen_id: "k", agents: [] });
    setLastMove(lead);
    call.mockReset();
    call.mockImplementation(async (cmd: string) => (cmd === "agent_move_back" ? { state: "lead_pending" } : cmd === "accounts_list" ? [main, work] : cmd === "agent_last_move" ? log() : null));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW * 1000);
      const bar = limitBar(NOW * 1000)!;
      expect(bar.textContent).toContain("Yoke moved the lead agent");
      [...bar.querySelectorAll("button")].find((b) => b.textContent === "Move back")!.click();
      await flush();
    } finally {
      vi.useRealTimers();
    }
  }

  it("says the move is under way until the core's window for it ends", async () => {
    // The core stops offering the move while the request is pending.
    await pressMoveBack(() => ({ last: null, held: [] }));
    await refreshLimits();
    expect(limitBar(NOW * 1000)!.querySelector(".limit-asked")!.textContent).toBe(said);
    expect(live().textContent).toContain(said);
    // After two of the core's checks it reports a lead that hasn't resumed as a problem instead.
    expect(limitBar((NOW + 121) * 1000)?.querySelector(".limit-asked") ?? null).toBeNull();
    expect(limitBar(NOW * 1000)?.querySelector(".limit-asked") ?? null).toBeNull();
  });

  it("ends on a newer move of the lead, but not on another agent's move or problem", async () => {
    const other = { at: NOW + 5, project: "p1", cook: "eng", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" };
    await pressMoveBack(() => ({ last: other, held: [], failures: [{ at: NOW + 5, detail: "Check the handover.", project: "p1", cook: "eng" }] }));
    await refreshLimits();
    expect(limitBar((NOW + 10) * 1000)!.querySelector(".limit-asked")!.textContent).toBe(said);
    setLastMove({ ...lead, at: NOW + 20 });
    expect(limitBar((NOW + 30) * 1000)!.querySelector(".limit-asked")).toBeNull();
  });

  it("gives way at once to the core's problem with the lead", async () => {
    await pressMoveBack(() => ({ last: null, held: [], failures: [{ at: NOW + 5, detail: "Yoke is still waiting for the lead's account change. Check the lead's live screen.", project: "p1", cook: "sous" }] }));
    await refreshLimits();
    const bar = limitBar((NOW + 10) * 1000)!;
    expect(bar.querySelector(".limit-asked")).toBeNull();
    expect(bar.textContent).toContain("Yoke is still waiting for the lead's account change.");
  });
});

describe("a failed move", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("says why under the button, for Move paused agents and for Move back alike", async () => {
    state.role = "host";
    setLimitAccounts([main, work]);
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    setLastMove(null);
    call.mockReset();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_move_paused") throw { kind: "failed", message: "command failed: Yoke couldn't move the agent: the agent stays paused on \"Main\": the new agent couldn't start (no folder)." };
      if (cmd === "agent_move_back") throw { kind: "failed", message: "command failed: kitchen: exit status 2\nstack trace" };
      if (cmd === "accounts_list") return [main, work];
      return null;
    });
    limitBar(NOW * 1000)!.querySelector<HTMLButtonElement>(".limit-move")!.click();
    await flush();
    const why = limitBar(NOW * 1000)!.querySelector(".limit-problem")!;
    expect(why.textContent).toBe("Yoke couldn't move the agent: the agent stays paused on \"Main\": the new agent couldn't start (no folder).");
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
    state.projects = [{ id: "p1", name: "Yoke", kitchen: { host: "local", name: "k1" } }] as never;
    call.mockReset();
    const detail = "Check the handover to the new agent. Compare the old agent's interrupted tickets with the new agent's queue before sending them again.";
    const line = `2 agents in Yoke: ${detail}`;
    call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [] : {
      last: null, held: [],
      failures: [
        { at: NOW - 60, detail, project: "p1", cook: "eng" },
        { at: NOW - 120, detail, project: "p1", cook: "qa" },
        { at: NOW - 24 * 3600 - 1, detail: "An older handoff failed.", project: "p1", cook: "web" },
      ],
    });
    await refreshLimits();
    const bar = limitBar(NOW * 1000)!;
    expect(bar.className).toBe("limit-bar limit-danger");
    expect([...bar.querySelectorAll(".limit-problem")].map((p) => p.textContent)).toEqual([line]);
    expect(live().textContent).toBe(line);
    setLimitAccounts([reading(80)]);
    const withUsage = limitBar(NOW * 1000)!;
    expect(chip(withUsage).classList.contains("limit-info")).toBe(true);
    expect(details(withUsage).hidden).toBe(true);
    expect(withUsage.querySelector(".limit-problem")?.textContent).toBe(line);
    expect(limitBar((NOW + 24 * 3600) * 1000)).toBeNull();
    expect(live().textContent).toBe("");
    call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [] : { last: null, held: [] });
    await refreshLimits();
    expect(limitBar(NOW * 1000)).toBeNull();
  });

  it("says which agents a logged handover problem is about, by the person's names, never kitchen names", async () => {
    state.role = "host";
    state.status.clear();
    state.projects = [{ id: "p1", name: "Yoke", kitchen: { host: "local", name: "k1" } }] as never;
    agents.aliases = { p1: { finch: "Ada" } };
    call.mockReset();
    const detail = "Check the handover to the new agent. Compare the old agent's interrupted tickets with the new agent's queue before sending them again.";
    call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [] : {
      last: null, held: [],
      failures: [
        { at: NOW - 60, detail, project: "p1", cook: "eng" },
        { at: NOW - 60, detail, project: "p1", cook: "qa" },
        { at: NOW - 60, detail, project: "p1", cook: "finch" },
      ],
    });
    try {
      await refreshLimits();
      const lines = [...limitBar(NOW * 1000)!.querySelectorAll(".limit-problem")].map((p) => p.textContent);
      expect(lines).toEqual([`Ada, 2 agents in Yoke: ${detail}`]);
      expect(lines.join(" ")).not.toMatch(/\b(eng|qa|finch)\b/);
    } finally {
      agents.aliases = {};
      call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [] : { last: null, held: [] });
      await refreshLimits();
    }
  });

  it("shows one detail when a manual move fails and the same handoff is logged", async () => {
    state.role = "host";
    const now = Date.now();
    const detail = "Check the handover to the new agent. Compare the old agent's interrupted tickets with the new agent's queue before sending them again.";
    state.projects = [{ id: "p1", name: "Yoke", kitchen: { host: "local", name: "k1" } }] as never;
    setLimitAccounts([main, work]);
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    call.mockReset();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_move_paused") {
        throw { kind: "failed", message: `command failed: Yoke couldn't move the agent: The ticket handover needs attention. ${detail}` };
      }
      return cmd === "accounts_list" ? [main, work] : { last: null, held: [], failures: [{ at: Math.floor(now / 1000), detail, project: "p1", cook: "eng" }] };
    });
    try {
      limitBar(now)!.querySelector<HTMLButtonElement>(".limit-move")!.click();
      await flush();
      expect([...limitBar(now)!.querySelectorAll(".limit-problem")].map((p) => p.textContent)).toEqual([`An agent in Yoke: ${detail}`]);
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

it("promises no move when neither running nor paused agents move on their own", () => {
  state.role = "host";
  setLimitAccounts([main, work]);
  setLimitSwitchAt(0);
  expect(limitBar(NOW * 1000)!.querySelector(".limit-plan")!.textContent).toBe("What you can do · Choose when Yoke moves agents in Settings → Usage limits, or wait for this account’s limit to reset. This account’s 5-hour limit resets in 1h.");
  setLimitMovePaused(true);
  expect(limitBar(NOW * 1000)!.querySelector(".limit-plan")!.textContent).toContain("if they pause on a limit");
});

it("keeps the saved switch setting when an older poll finishes", async () => {
  state.role = "host";
  setLimitMovePaused(true);
  setLimitAccounts([main, work]);
  setLimitSwitchAt(90);
  const plan = () => limitBar(NOW * 1000)!.querySelector(".limit-plan")!.textContent;
  const enabled = plan();
  expect(enabled).toContain("Work");
  let finish!: (log: unknown) => void;
  call.mockReset();
  call.mockImplementation((cmd: string) => cmd === "accounts_list"
    ? Promise.resolve([main, work]) : new Promise((resolve) => { finish = resolve; }));
  const poll = refreshLimits();
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  setLimitSwitchAt(0);
  const off = plan();
  expect(off).not.toBe(enabled);
  finish({ last: null, held: [], switch_at: 90 });
  await poll;
  expect(plan()).toBe(off);
  call.mockReset();
});

it("updates from Accounts immediately and doesn't restore a removed hand-off target when an old poll finishes", async () => {
  state.role = "host";
  setLimitSwitchAt(90);
  setLimitAccounts([main, work]);
  const plan = () => limitBar(NOW * 1000)!.querySelector(".limit-plan")!.textContent;
  expect(plan()).toContain("Work");
  let finish!: (list: typeof main[]) => void;
  call.mockReset();
  call.mockImplementation((cmd: string) => cmd === "accounts_list"
    ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ last: null, held: [], switch_at: 90 }));
  const poll = refreshLimits();
  setLimitAccountsFromSettings([main], beginAccountsRead());
  expect(plan()).toContain("Add another Claude account in Settings → Accounts");
  finish([main, work]);
  await poll;
  expect(plan()).not.toContain("Work");
  expect(plan()).toContain("Add another Claude account in Settings → Accounts");
  call.mockReset();
});

it("keeps a newer poll when Settings publishes a list buffered during an edit", async () => {
  state.role = "host";
  setLimitSwitchAt(90);
  setLimitAccounts([main, work]);
  const plan = () => limitBar(NOW * 1000)!.querySelector(".limit-plan")!.textContent;
  const bufferedRead = beginAccountsRead();
  call.mockReset();
  call.mockImplementation(async (cmd: string) => cmd === "accounts_list"
    ? [main] : { last: null, held: [], switch_at: 90 });
  await refreshLimits();
  expect(plan()).toContain("Add another Claude account in Settings → Accounts");
  setLimitAccountsFromSettings([main, work], bufferedRead);
  expect(plan()).toContain("Add another Claude account in Settings → Accounts");
  call.mockReset();
});

describe("the failure line", () => {
  it("stays while a limit-paused agent is left, and goes once neither one nor a move to undo is", async () => {
    state.role = "host";
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    setLastMove(null);
    call.mockReset();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_move_paused") throw { kind: "failed", message: "command failed: Yoke couldn't move the agent: the agent isn't yours." };
      if (cmd === "accounts_list") return [main, work];
      if (cmd === "agent_last_move") return { last: null, held: [] };
      return null;
    });
    setLimitAccounts([main, work]);
    limitBar(Date.now())!.querySelector<HTMLButtonElement>(".limit-move")!.click();
    await new Promise((r) => setTimeout(r, 0));
    await refreshLimits();
    expect(limitBar(Date.now())!.querySelector(".limit-problem")!.textContent).toBe("Yoke couldn't move the agent: the agent isn't yours.");
    // The agent resumed elsewhere and there is no move to undo: the line goes with the bar.
    state.status.clear();
    await refreshLimits();
    expect(limitBar(Date.now())).toBeNull();
  });
});

describe("closing the limit banners", () => {
  const usageClose = (bar: ParentNode) => bar.querySelector<HTMLButtonElement>('[aria-label="Close usage warning"]');
  const forget = () => { localStorage.removeItem("yoke.dismissed-banners"); resetClosedBanners(); };

  it("closes the usage warning, even at its limit, until its level or accounts change, across a reload", () => {
    state.role = "host";
    forget();
    try {
      setLimitAccounts([reading(100)]);
      usageClose(limitBar(NOW * 1000)!)!.click();
      expect(limitBar(NOW * 1000)).toBeNull();
      expect(live().textContent).toBe("");
      // A reload forgets the window's memory; the closed banner stays closed from local storage.
      resetClosedBanners();
      setLimitAccounts([reading(97)]);
      expect(limitBar(NOW * 1000), "same level, same account").toBeNull();
      setLimitAccounts([reading(92)]);
      expect(chip(limitBar(NOW * 1000)!), "a new level shows again").not.toBeNull();
      usageClose(limitBar(NOW * 1000)!)!.click();
      setLimitAccounts([reading(92), { ...work, ...reading(91), id: "w", label: "Work", dir: "/acc/w" }]);
      expect(chip(limitBar(NOW * 1000)!), "another account near its limit shows again").not.toBeNull();
    } finally {
      forget();
    }
  });

  it("closes the problems line until a problem changes, across a reload", async () => {
    state.role = "host";
    state.status.clear();
    forget();
    state.projects = [{ id: "p1", name: "Yoke", kitchen: { host: "local", name: "k1" } }] as never;
    const detail = "Check the handover to the new agent. Compare the old agent's interrupted tickets with the new agent's queue before sending them again.";
    let failures = [{ at: NOW - 60, detail, project: "p1", cook: "eng" }];
    call.mockReset();
    call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [] : { last: null, held: [], failures });
    const problems = () => [...(limitBar(NOW * 1000)?.querySelectorAll(".limit-problem") ?? [])].map((p) => p.textContent);
    try {
      await refreshLimits();
      expect(problems()).toEqual([`An agent in Yoke: ${detail}`]);
      limitBar(NOW * 1000)!.querySelector<HTMLButtonElement>('[aria-label="Close these problems"]')!.click();
      expect(problems()).toEqual([]);
      // A reload forgets the window's memory; local storage still says the line was closed.
      resetClosedBanners();
      await refreshLimits();
      expect(problems(), "still closed after a reload").toEqual([]);
      failures = [...failures, { at: NOW - 30, detail: "The new agent is ready but Yoke couldn't confirm that the old one stopped.", project: "p1", cook: "qa" }];
      await refreshLimits();
      expect(problems(), "a new problem shows the line again").toHaveLength(2);
    } finally {
      forget();
      call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [] : { last: null, held: [] });
      await refreshLimits();
    }
  });

  it("closes the paused-agents warning down to its Move button, which is offered nowhere else", () => {
    state.role = "host";
    forget();
    setLimitAccounts([main, work]);
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    try {
      const bar = limitBar(NOW * 1000)!;
      bar.querySelector<HTMLButtonElement>('[aria-label="Close paused-agents warning"]')!.click();
      const closed = limitBar(NOW * 1000)!;
      expect(closed.textContent).not.toContain("hit its limit");
      expect(closed.textContent).toContain("Agents paused on a limit.");
      expect(closed.querySelector(".limit-move")!.textContent).toBe("Move paused agents");
      expect(closed.querySelector('[aria-label="Close paused-agents warning"]')).toBeNull();
    } finally {
      state.status.clear();
      forget();
    }
  });

  it("keeps a closed usage warning closed when the same window's reset time is read a second later or earlier", () => {
    state.role = "host";
    forget();
    const resetting = (at: number) => {
      const r = reading(100);
      r.meter.windows[0].resets_at = at;
      return r;
    };
    try {
      setLimitAccounts([resetting(1798327855)]);
      const now = 1798320000 * 1000;
      usageClose(limitBar(now)!)!.click();
      for (const at of [1798327856, 1798327854]) {
        setLimitAccounts([resetting(at)]);
        expect(limitBar(now), String(at)).toBeNull();
      }
      // A reload forgets the window's memory; local storage still says what was closed.
      resetClosedBanners();
      expect(limitBar(now), "after a reload").toBeNull();
      setLimitAccounts([resetting(1798327855 + 5 * 3600)]);
      expect(chip(limitBar(now)!), "the next window").not.toBeNull();
    } finally {
      forget();
    }
  });

  it("shows a closed usage warning again after its window resets and fills again", () => {
    state.role = "host";
    forget();
    try {
      setLimitAccounts([reading(100)]);
      usageClose(limitBar(NOW * 1000)!)!.click();
      expect(limitBar(NOW * 1000)).toBeNull();
      const next = reading(100);
      next.meter.windows[0].resets_at = NOW + 3600 + 5 * 3600;
      setLimitAccounts([next]);
      expect(chip(limitBar(NOW * 1000)!), "the next window at its limit").not.toBeNull();
    } finally {
      forget();
    }
  });

  it("shows a closed paused warning again when agents pause again after all were seen running", () => {
    state.role = "host";
    forget();
    setLimitAccounts([main]);
    const paused = { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] };
    const text = () => limitBar(NOW * 1000)?.textContent ?? "";
    state.projects = [{ id: "p1", kitchen: { host: "local", name: "k" } }];
    state.loaded = true;
    state.status.set("p1", paused);
    try {
      limitBar(NOW * 1000)!.querySelector<HTMLButtonElement>('[aria-label="Close paused-agents warning"]')!.click();
      // A reload reads statuses again: until its agents are read the warning stays closed.
      for (const reading of ["preparing", "loading", { kind: "unreachable", message: "can't reach box" }]) {
        state.status.set("p1", reading);
        expect(text(), JSON.stringify(reading)).not.toContain("Agents paused");
      }
      state.status.set("p1", paused);
      expect(text(), "still the same pause").not.toContain("hit its limit");
      state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "idle", active: null }] });
      limitBar(NOW * 1000);
      state.status.set("p1", paused);
      expect(text(), "a new pause").toContain("hit its limit");
    } finally {
      state.status.clear();
      state.projects = [];
      state.loaded = false;
      forget();
    }
  });

  it("closes a paused warning with no Move button entirely", () => {
    state.role = "host";
    forget();
    setLimitAccounts([main]);
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    try {
      const bar = limitBar(NOW * 1000)!;
      expect(bar.querySelector(".limit-move")).toBeNull();
      bar.querySelector<HTMLButtonElement>('[aria-label="Close paused-agents warning"]')!.click();
      // The usage chip for the same full account is its own banner, with its own close control.
      const rest = limitBar(NOW * 1000)!;
      expect(rest.textContent).not.toContain("Agents paused");
      expect(usageClose(rest)).not.toBeNull();
    } finally {
      state.status.clear();
      forget();
    }
  });
});

describe("the move notice's colour", () => {
  const move = { at: NOW, project: "p1", cook: "eng", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" };
  const row = (bar: ParentNode) => bar.querySelector<HTMLElement>(".limit-moved")!;

  it("shows a move that worked as blue information on its own", () => {
    state.role = "host";
    setLimitAccounts([reading(50)]);
    setLastMove(move);
    const bar = limitBar(NOW * 1000)!;
    expect(bar.className).toBe("limit-bar limit-info");
    expect(row(bar).className).toBe("limit-moved limit-info");
  });

  it("keeps the move blue while a failed handover beside it stays red", async () => {
    state.role = "host";
    state.projects = [{ id: "p1", name: "Yoke", kitchen: { host: "local", name: "k1" } }];
    const detail = "The new agent couldn't start.";
    call.mockImplementation(async (cmd: string) => cmd === "accounts_list" ? [reading(50)] : cmd === "agent_move_plan" ? [] : { last: move, held: [], failures: [{ at: NOW - 60, detail, project: "p1", cook: "eng" }] });
    await refreshLimits();
    const bar = limitBar(NOW * 1000)!;
    expect(bar.className).toBe("limit-bar limit-danger");
    expect(row(bar).className).toBe("limit-moved limit-info");
    const problem = bar.querySelector<HTMLElement>(".limit-problem")!;
    expect(problem.textContent).toBe(`An agent in Yoke: ${detail}`);
    expect(problem.closest(".limit-info")).toBeNull();
    state.projects = [];
  });
});

describe("Settings places in the limit banners", () => {
  it("opens Settings → Usage limits from the paused banner's words, by click or keyboard", () => {
    state.role = "host";
    setLimitAccounts([main, work]);
    setLastMove(null, [], [], false);
    state.status.set("p1", { kitchen_id: "k", agents: [{ name: "eng", role: "eng", state: "paused", active: null, paused: "rate_limit: monthly spend limit" }] });
    const opened: string[] = [];
    const listen = (e: Event) => opened.push(String((e as CustomEvent).detail));
    window.addEventListener("yoke:open-settings", listen);
    try {
      const link = limitBar(NOW * 1000)!.querySelector<HTMLAnchorElement>(".limit-main a.settings-link")!;
      expect(link.textContent).toBe("Settings → Usage limits");
      expect(link.getAttribute("href")).toBe("#settings-usage-limits");
      link.click();
      expect(opened).toEqual(["Usage limits"]);
    } finally {
      window.removeEventListener("yoke:open-settings", listen);
      state.status.clear();
    }
  });
});
