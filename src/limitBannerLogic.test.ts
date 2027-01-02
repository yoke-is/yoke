import { describe, expect, it } from "vitest";
import type { AccountView } from "./accounts";
import limitPauseCases from "./limitPauseCases.json";
import { announcement, handoffLines, leadPendingLine, limitBanner, movedLine, moveProblem, pauseBanner, pausedStillClosed, planLines, type PlannedAgent, signedOutBanner, worstWindow, withPlanStep, usageStillClosed } from "./limitBannerLogic";

const NOW = 1_000_000;
const HOUR = 3600;

function acct(id: string, label: string, windows: [string, number][] | null, extra: Partial<AccountView> = {}): AccountView {
  return {
    id,
    provider: "claude",
    label,
    dir: id === "claude-default" ? "" : `/acc/${id}`,
    expected_email: null,
    logged_in: true,
    email: null,
    warning: null,
    meter: windows && { windows: windows.map(([name, used_percent]) => ({ name, used_percent, resets_at: NOW + 2 * HOUR })), plan: null, as_of: NOW, source: "kitchen" },
    tap: true,
    pending: false,
    ...extra,
  };
}

describe("limitBanner", () => {
  it("stays hidden below 80%, and when no account has a reading", () => {
    expect(limitBanner([acct("a", "Main", [["5h", 79.4], ["7d", 40]])], NOW)).toBeNull();
    expect(limitBanner([acct("a", "Main", null)], NOW)).toBeNull();
    expect(limitBanner([], NOW)).toBeNull();
  });

  it("counts this Mac's login on a saved account once, as Settings lists it", () => {
    const banner = limitBanner([
      acct("claude-default", "This Mac's Claude login", [["5h", 85]], { same_login_as: "Personal" }),
      acct("p", "Personal", [["5h", 85]], { mac_login: true }),
      acct("w", "Work", [["5h", 10]]),
    ], NOW);
    expect(banner?.count).toBe("1 of 2 accounts near limit");
  });

  it("still warns about this Mac's working login while the saved account it is on reads signed out", () => {
    const banner = limitBanner([
      acct("claude-default", "This Mac's Claude login", [["5h", 85]], { same_login_as: "Personal", sign_in: "in" }),
      acct("p", "Personal", [["5h", 85]], { mac_login: true, sign_in: "out", logged_in: false }),
    ], NOW);
    expect(banner?.count).toBe("1 account near limit");
  });

  it("turns blue at 80, yellow at 90 and red at 95, on the most-used window", () => {
    expect(limitBanner([acct("a", "Main", [["5h", 10], ["7d", 80]])], NOW)?.level).toBe("info");
    expect(limitBanner([acct("a", "Main", [["5h", 90]])], NOW)?.level).toBe("warn");
    expect(limitBanner([acct("a", "Main", [["5h", 94.9]])], NOW)?.level).toBe("warn");
    expect(limitBanner([acct("a", "Main", [["5h", 95]])], NOW)?.level).toBe("danger");
  });

  it("warns on the monthly spend cap like any window, with no countdown, and not when its use is unknown", () => {
    const spend = (used_percent: number | null) => ({ spend: { used_percent, as_of: NOW } });
    const b = limitBanner([acct("a", "Main", [["5h", 10]], spend(91)), acct("w", "Work", [["5h", 5]])], NOW)!;
    expect(b.level).toBe("warn");
    expect(b.text).toBe("Claude account “Main” is at 91% of its monthly spend limit.");
    expect(b.reset).toBeUndefined();
    expect(limitBanner([acct("a", "Main", null, spend(96))], NOW)?.level).toBe("danger");
    expect(limitBanner([acct("a", "Main", [["5h", 10]], spend(null))], NOW)).toBeNull();
    expect(limitBanner([acct("a", "Main", [["5h", 85]], spend(50))], NOW)!.text).toContain("of its 5-hour limit");
    // A full cap leaves no room to move agents to.
    const full = limitBanner([acct("a", "Main", [["5h", 96]]), acct("w", "Work", [["5h", 5]], spend(99))], NOW)!;
    expect(full.action).toBe("Add another Claude account in Settings → Accounts, or wait for this account’s limit to reset.");
  });

  it("counts accounts near their limits and asks for another Claude account when none can take the work", () => {
    const b = limitBanner([
      acct("claude-default", "This Mac’s Claude login", [["7d", 95]]),
      acct("b", "Work", [["7d", 86]]),
      acct("c", "Spare", [["7d", 91]]),
    ], NOW);
    expect(b).toMatchObject({
      level: "danger",
      count: "3 of 3 accounts near limit",
      text: "This Mac’s Claude login is at 95% of its weekly limit.",
      reset: "Resets in 2h",
      room: "All 3 Claude accounts are near their limits",
      plan: "Keep agents on their current accounts.",
      action: "Add another Claude account in Settings → Accounts, or wait for this account’s limit to reset.",
    });
  });

  it("shows the 90% hand-off at 80%, names the least-used eligible account, and keeps reset time out of announcements", () => {
    const accounts = [
      acct("a", "Main", [["5h", 80]]), acct("b", "Work", [["5h", 34]]), acct("c", "Spare", [["5h", 12]]),
      acct("d", "Warned", [["5h", 1]], { warning: "different account" }),
      acct("e", "Capped", [["5h", 1]], { spend: { used_percent: 80, as_of: NOW } }),
      acct("x", "Signed out", [["5h", 99]], { logged_in: false }),
    ];
    const b = limitBanner(accounts, NOW)!;
    expect(b).toMatchObject({ level: "info", count: "2 of 5 accounts near limit", room: "2 accounts have room",
      plan: "At 90%, move eligible agents to Spare one at a time." });
    expect(announcement(b)).toContain(`What Yoke will do. ${b.plan}`);
    expect(announcement(b)).toBe(announcement(limitBanner(accounts, NOW + 120)));
    expect(announcement(b)).not.toContain("Resets in");
  });

  it("doesn't claim room it can't see, and ignores other kinds and signed-out accounts", () => {
    const unread = limitBanner([acct("a", "Main", [["5h", 91]]), acct("b", "Spare", null)], NOW)!;
    expect(unread.plan).toBe("Try moving eligible agents to “Spare” one at a time. Yoke hasn’t read its plan usage yet.");
    expect(unread.room).toBeUndefined();
    const codex = acct("c", "Codex Pro", [["5h", 5]], { provider: "codex" });
    const out = acct("d", "Old", [["5h", 5]], { logged_in: false });
    expect(limitBanner([acct("a", "Main", [["5h", 91]]), codex, out], NOW)!.action).toBe("Add another Claude account in Settings → Accounts, or wait for this account’s limit to reset.");
  });

  it("names each signed-out account, and not one whose sign-in couldn't be checked", () => {
    const main = acct("claude-default", "This Mac’s Claude login", null);
    const out = acct("a", "DROdio AmForge", [["7d", 3]], { logged_in: false, sign_in: "out" });
    const lab = acct("b", "Lab", null, { logged_in: false, sign_in: "out" });
    const odd = acct("c", "Odd", null, { logged_in: false, sign_in: "unchecked" });
    expect(signedOutBanner([main, odd], NOW)).toBeNull();
    expect(signedOutBanner([main, out, odd], NOW)).toEqual({ level: "danger", text: "Claude account “DROdio AmForge” is signed out and needs to sign in again.", key: JSON.stringify(["a"]) });
    expect(signedOutBanner([lab, out], NOW)!.text).toBe("Claude account “Lab” and Claude account “DROdio AmForge” are signed out and need to sign in again.");
    expect(signedOutBanner([{ ...out, pending: true }, odd], NOW)).toBeNull();
    expect(signedOutBanner([lab, out], NOW)!.key).toBe(JSON.stringify(["a", "b"]));
  });

  it("warns 14 days before a one-year token ends, and counts an ended one as signed out", () => {
    const day = 86400;
    const token = (id: string, label: string, ends: number | null, extra: Partial<AccountView> = {}) => acct(id, label, null, { keychain: true, token_ends: ends, ...extra });
    const far = token("a", "Agents", NOW + 30 * day);
    const unknown = token("u", "Unknown", null);
    expect(signedOutBanner([far, unknown], NOW)).toBeNull();
    const soon = token("b", "Night shift", NOW + 9 * day - 60);
    expect(signedOutBanner([far, soon], NOW)).toEqual({ level: "warn", text: "The one-year token of Claude account “Night shift” ends in 9 days. Renew it in Settings.", key: JSON.stringify(["token:b:14"]) });
    // Closing the 14-day warning doesn't close the last day's.
    expect(signedOutBanner([token("b", "Night shift", NOW + 3600)], NOW)!.key).toBe(JSON.stringify(["token:b:1"]));
    expect(signedOutBanner([token("b", "Night shift", NOW + 14 * day)], NOW)!.level).toBe("warn");
    expect(signedOutBanner([token("b", "Night shift", NOW + 14 * day + 1)], NOW)).toBeNull();
    const sooner = token("c", "Lab", NOW + 3600);
    expect(signedOutBanner([soon, sooner], NOW)!.text).toBe("The one-year tokens of Claude account “Night shift” and Claude account “Lab” end within 14 days, the first within a day. Renew them in Settings.");
    // The backend reports an ended token as signed out; it's named once, as signed out.
    const ended = token("d", "Old", NOW - day, { logged_in: false, sign_in: "out" });
    expect(signedOutBanner([ended, soon], NOW)).toEqual({
      level: "danger",
      text: "Claude account “Old” is signed out and needs to sign in again. The one-year token of Claude account “Night shift” ends in 9 days. Renew it in Settings.",
      key: JSON.stringify(["d", "token:b:14"]),
    });
  });

  it("honors a custom or disabled switch threshold and the global stop", () => {
    const accounts = [acct("a", "Main", [["5h", 91]]), acct("b", "Work", [["5h", 75]])];
    expect(limitBanner(accounts, NOW, 70)).toMatchObject({
      room: "No other Claude account has room",
      action: "Add another Claude account in Settings → Accounts, or wait for this account’s limit to reset.",
    });
    expect(limitBanner(accounts, NOW, 85)!.plan).toBe("Move eligible agents to Work one at a time.");
    expect(limitBanner(accounts, NOW, 95)!.plan).toBe("At 95%, move eligible agents to Work one at a time.");
    expect(limitBanner(accounts, NOW, 0)!.plan).toBe("Move eligible agents to Work if they pause on a limit.");
    const unknown = limitBanner(accounts, NOW, null)!;
    // Moves are off, or the settings aren't read yet: no plan is made up, but there is still a step.
    expect(unknown.plan).toBeUndefined();
    expect(announcement(unknown)).toBe(`${unknown.text} What you can do. Choose when Yoke moves agents in Settings → Usage limits, or wait for this account’s limit to reset.`);
    expect(unknown.resets).toBe("This account’s 5-hour limit resets in 2h.");
    // With nowhere to move them, those settings would change nothing.
    expect(limitBanner([accounts[0]], NOW, null)!.action).toBe("Add another Claude account in Settings → Accounts, or wait for this account’s limit to reset.");
    expect(limitBanner(accounts, NOW, 90, true)!.plan).toBe("Wait until Yoke resumes.");
  });

  it("names a step the person can take in every case, and when that limit resets if that is known", () => {
    const main = (percent: number) => acct("a", "Main", [["5h", percent]]);
    const work = acct("b", "Work", [["5h", 20]]);
    const codex = acct("c", "Codex", [["7d", 91]], { provider: "codex" });
    const steps = (accounts: AccountView[], switchAt = 90, stopped = false) => {
      const b = withPlanStep(limitBanner(accounts, NOW, switchAt, stopped), [])!;
      return [b.action, b.resets];
    };
    const sooner = "You don’t need to do anything. To move agents sooner, choose 80% in Settings → Usage limits.";
    const resets = "This account’s 5-hour limit resets in 2h.";
    expect(steps([main(85), work])).toEqual([sooner, resets]);
    expect(steps([main(85), acct("b", "Spare", null)])).toEqual([sooner, resets]);
    // Already moving: a lower percentage would change nothing.
    expect(steps([main(91), work])).toEqual(["You don’t need to do anything. To give agents more room, add another Claude account in Settings → Accounts.", resets]);
    expect(steps([main(91), work], 0)).toEqual(["You don’t need to do anything. To move agents before they pause, choose 80% in Settings → Usage limits.", resets]);
    expect(steps([main(91)])).toEqual(["Add another Claude account in Settings → Accounts, or wait for this account’s limit to reset.", resets]);
    expect(steps([codex, main(10)])).toEqual(["Add a Claude agent to keep work going, or wait for this account’s limit to reset.", "This account’s weekly limit resets in 2h."]);
    expect(steps([codex])).toEqual(["Add a Claude account in Settings → Accounts to keep work going, or wait for this account’s limit to reset.", "This account’s weekly limit resets in 2h."]);
    expect(steps([main(91), work], 90, true)).toEqual(["Resume when you’re ready.", undefined]);
    // The Codex account is nearer its limit, but the step is about the Claude one.
    expect(steps([{ ...codex, meter: { ...codex.meter!, windows: [{ name: "7d", used_percent: 96, resets_at: NOW + 9 * HOUR }] } }, main(91)])[1]).toBe("This Claude account’s 5-hour limit resets in 2h.");
    // Room comes back only once every limit that is nearly full has reset.
    const both = (weekly: number, at: number, extra = {}) => {
      const a = acct("a", "Main", [["5h", 91]], extra);
      a.meter!.windows.push({ name: "7d", used_percent: weekly, resets_at: at });
      return steps([a])[1];
    };
    expect(both(85, NOW + 50 * HOUR)).toBe("This account’s weekly limit is nearly full too, and resets in 2d 2h.");
    expect(both(85, NOW + HOUR)).toBe(resets);
    expect(both(79, NOW + 50 * HOUR)).toBe(resets);
    expect(both(85, NOW - 1)).toBe(resets);
    expect(both(20, NOW + 50 * HOUR, { spend: { used_percent: 85, as_of: NOW } })).toBe("This account’s monthly spend limit is nearly full too.");
    // Monthly spend has no known reset.
    expect(steps([acct("a", "Main", [["5h", 10]], { spend: { used_percent: 91, as_of: NOW } })])).toEqual(["Add another Claude account in Settings → Accounts, or wait for this account’s limit to reset.", undefined]);
  });

  it("does not round into the next threshold or promise automatic Codex moves", () => {
    const codex = acct("c", "Codex", [["5h", 89.9]], { provider: "codex" });
    expect(limitBanner([codex], NOW)).toMatchObject({ level: "info", count: "1 account near limit",
      text: "Codex account “Codex” is at 89% of its 5-hour limit.", plan: "Keep Codex agents on their current accounts." });
  });

  it("keeps the higher Codex warning visible without hiding a Claude account that needs room", () => {
    const codex = acct("c", "Codex Pro", [["5h", 96]], { provider: "codex" });
    const claude = acct("a", "Main", [["5h", 91]]);
    const b = limitBanner([codex, claude], NOW)!;
    expect(b).toMatchObject({ level: "danger", count: "2 of 2 accounts near limit", action: "Add another Claude account in Settings → Accounts, or wait for this Claude account’s limit to reset.",
      plan: "Keep Claude agents on their current accounts." });
    expect(b.text).toBe("Codex account “Codex Pro” is at 96% of its 5-hour limit. Claude account “Main” is at 91% of its 5-hour limit.");
    expect(b.reset).toBeUndefined();
    const spare = acct("w", "Work", [["5h", 26]]);
    expect(limitBanner([codex, claude, spare], NOW)).toMatchObject({ level: "danger", count: "2 of 3 accounts near limit",
      room: "1 Claude account has room", plan: "Move eligible Claude agents to Work one at a time." });
  });

  it("picks the account closest to its limit and ignores windows that have reset", () => {
    const stale = acct("a", "Main", [["5h", 99]]);
    stale.meter!.windows[0].resets_at = NOW - 1;
    expect(worstWindow(stale, NOW)).toBeNull();
    expect(limitBanner([stale], NOW)).toBeNull();
    const b = limitBanner([acct("a", "Main", [["5h", 82]]), acct("b", "Work", [["5h", 93]], { provider: "codex" })], NOW)!;
    expect(b.text).toMatch(/^Codex account “Work” is at 93% of its 5-hour limit/);
  });
});

describe("planLines", () => {
  const agent = (cook: string, how: PlannedAgent["how"], account = "a", project = "p"): PlannedAgent => ({ project, cook, account, how });

  it("names the account the plan would move agents off only when it names somewhere to go", () => {
    expect(limitBanner([acct("a", "Main", [["5h", 91]]), acct("b", "Work", [["5h", 20]])], NOW)!.moveFrom).toBe("a");
    expect(limitBanner([acct("a", "Main", [["5h", 91]]), acct("b", "Spare", null)], NOW)!.moveFrom).toBe("a");
    expect(limitBanner([acct("a", "Main", [["5h", 91]])], NOW)!.moveFrom).toBeUndefined();
    expect(limitBanner([acct("a", "Main", [["5h", 91]]), acct("b", "Work", [["5h", 20]])], NOW, 90, true)!.moveFrom).toBeUndefined();
  });

  it("says which agents on that account are replaced, wait for the person, or stay and why", () => {
    const plan = [
      agent("app", "replaced"), agent("qa", "replaced"), agent("api", "replaced"), agent("back", "held"),
      agent("lead", "concierge"), agent("cx", "codex", "a"), agent("sam", "not_yours"), agent("old", "not_running"),
      agent("elsewhere", "replaced", "b"),
    ];
    expect(planLines(plan, "a")).toEqual([
      "Replaced by a new agent with the same tickets: 3 agents.",
      "Wait for you after a Move back or a failed move: an agent.",
      "Stay: the Concierge, an agent (Codex), an agent (not confirmed as yours), an agent (not running).",
    ]);
    expect(planLines(plan, "z")).toEqual([]);
  });

  // The core sends not_yours for another person's agent and for one whose owner matches the person
  // only by name (limit_move.rs), so the words have to be true of both.
  it("never says an agent is someone else's when its owner may be the person", () => {
    expect(planLines([agent("qa", "not_yours")], "a")).toEqual(["Stay: an agent (not confirmed as yours)."]);
  });

  it("names an agent only by the name the person gave it, and counts the rest by project", () => {
    const plan = [agent("Dragon", "replaced"), agent("qa", "replaced"), agent("ops", "replaced", "a", "q"), agent("eng", "held", "a", "q")];
    const names = {
      given: (p: { cook: string }) => (p.cook === "qa" ? "Ada" : null),
      project: (id: string) => ({ p: "Yoke", q: "Site" })[id] ?? null,
    };
    const lines = planLines(plan, "a", names);
    expect(lines).toEqual([
      "Replaced by a new agent with the same tickets: Ada, an agent in Yoke, an agent in Site.",
      "Wait for you after a Move back or a failed move: an agent in Site.",
    ]);
    expect(lines.join(" ")).not.toMatch(/Dragon|ops|eng/);
  });

  it("gives every agent that stays its own reason, and counts projects by id even when names match", () => {
    const plan = [agent("cx", "codex"), agent("dx", "codex", "a", "q"), agent("ex", "codex", "a", "r"), agent("sam", "not_yours")];
    const names = {
      given: (p: { cook: string }) => (p.cook === "cx" ? "Ada" : null),
      project: (id: string) => ({ p: "Yoke", q: "Site", r: "Site" })[id] ?? null,
    };
    expect(planLines(plan, "a", names)).toEqual([
      "Stay: Ada (Codex), an agent in Site (Codex), an agent in Site (Codex), an agent in Yoke (not confirmed as yours).",
    ]);
  });
});

describe("pauseBanner", () => {
  const spend = "rate_limit: You've hit your monthly spend limit · your weekly limit resets 3pm";

  it("says agents paused on the account kitchen's limit pause names, in red", () => {
    const b = pauseBanner([acct("claude-default", "Main", [["5h", 6]])], [{ paused: spend, backend: "claude" }], NOW);
    expect(b).toEqual({
      level: "danger",
      text: "Agents paused: “Main” hit its limit. 1 agent on it is paused until someone resumes it. There's no other Claude account with room, so Yoke will stop working soon. Add one in Settings → Accounts.",
      key: JSON.stringify(["paused", ["claude-default"]]),
    });
  });

  it("never offers this Mac's login as room when it is the paused account's own login", () => {
    const accounts = [
      acct("claude-default", "This Mac's Claude login", [["5h", 6]], { same_login_as: "Personal" }),
      acct("p", "Personal", [["5h", 99]], { mac_login: true }),
    ];
    const b = pauseBanner(accounts, [{ paused: spend, account: "p" }], NOW)!;
    expect(b.text).toContain("There's no other Claude account with room");
  });

  it("counts the saved account paused when agents on this Mac's login are, whichever pause comes first", () => {
    const accounts = [
      acct("t", "Team", [["5h", 100]]),
      acct("claude-default", "This Mac's Claude login", [["5h", 6]], { same_login_as: "Personal" }),
      acct("p", "Personal", [["5h", 6]], { mac_login: true }),
    ];
    const b = pauseBanner(accounts, [{ paused: spend, account: "t" }, { paused: spend }], NOW)!;
    expect(b.text).not.toContain("Personal");
    expect(b.text).toContain("There's no other Claude account with room");
  });

  it("counts and names agents paused on either name of one login as one account", () => {
    const accounts = [
      acct("claude-default", "This Mac's Claude login", [["5h", 100]], { same_login_as: "Personal" }),
      acct("p", "Personal", [["5h", 100]], { mac_login: true }),
    ];
    const b = pauseBanner(accounts, [{ paused: spend }, { paused: spend, account: "p" }], NOW)!;
    expect(b.text).toContain("Agents paused: “Personal” hit its limit. 2 agents on it are paused until someone resumes them.");
    expect(b.text).not.toContain("more paused on other accounts");
    // Closing it while only agents on one name were paused keeps it closed for the other name.
    expect(b.key).toBe(JSON.stringify(["paused", ["p"]]));
    expect(pauseBanner(accounts, [{ paused: spend }], NOW)!.key).toBe(b.key);
  });

  it("names this Mac's login, not a signed-out saved account Settings shows apart, for agents paused on it", () => {
    const accounts = [
      acct("claude-default", "This Mac's Claude login", [["5h", 100]], { same_login_as: "Personal" }),
      acct("p", "Personal", [["5h", 100]], { mac_login: true, sign_in: "out", logged_in: false }),
    ];
    const b = pauseBanner(accounts, [{ paused: spend }], NOW)!;
    expect(b.text).toContain("Agents paused: “This Mac's Claude login” hit its limit.");
  });

  it("never offers the saved account as room for agents paused on this Mac's login, its own login", () => {
    const accounts = [
      acct("claude-default", "This Mac's Claude login", [["5h", 99]], { same_login_as: "Personal" }),
      acct("p", "Personal", [["5h", 6]], { mac_login: true }),
    ];
    const b = pauseBanner(accounts, [{ paused: spend }], NOW)!;
    expect(b.text).toContain("There's no other Claude account with room");
  });

  it("counts the cooks per account, never offers an account whose cooks are paused too, and ignores pauses that aren't limits", () => {
    const accounts = [acct("claude-default", "Main", [["5h", 6]]), acct("w", "Work", [["5h", 10]])];
    const b = pauseBanner(accounts, [{ paused: spend }, { paused: spend }, { paused: spend, account: "w" }, { paused: "waiting for login" }], NOW)!;
    expect(b.text).toBe("Agents paused: “Main” hit its limit. 2 agents on it are paused until someone resumes them. 1 more paused on other accounts. There's no other Claude account with room, so Yoke will stop working soon. Add one in Settings → Accounts.");
    expect(pauseBanner(accounts, [{ paused: spend }], NOW)!.text).toContain("Yoke is moving its agents to “Work”, one at a time.");
    expect(pauseBanner(accounts, [{ paused: "waiting for login" }], NOW)).toBeNull();
    expect(pauseBanner(accounts, [], NOW)).toBeNull();
  });

  it("names the account the mover picks: most room first, never one with a sign-in warning or a full spend cap", () => {
    const main = acct("claude-default", "Main", [["5h", 6]]);
    const busy = acct("b", "Busy", [["5h", 60]]), roomy = acct("r", "Roomy", [["5h", 10]]);
    expect(pauseBanner([main, busy, roomy], [{ paused: spend }], NOW)!.moveTo).toBe("Roomy");
    const warned = acct("x", "Warned", [["5h", 1]], { warning: "signed in as someone else" });
    expect(pauseBanner([main, warned, busy], [{ paused: spend }], NOW)!.moveTo).toBe("Busy");
    // The mover ranks by plan windows; a spend cap only rules an account out once it is as full as a window without room.
    const capped = acct("c", "Capped", [["5h", 1]], { spend: { used_percent: 85, as_of: NOW } });
    const spent = acct("s", "Spent", [["5h", 5]], { spend: { used_percent: 70, as_of: NOW } });
    expect(pauseBanner([main, capped, busy, spent], [{ paused: spend }], NOW)!.moveTo).toBe("Spent");
    // An unread account comes last, and only one the mover could use.
    const unread = acct("u", "Unread", null), warnedUnread = acct("wu", "Warned unread", null, { warning: "signed in as someone else" });
    expect(pauseBanner([main, unread, busy], [{ paused: spend }], NOW)!.moveTo).toBe("Busy");
    expect(pauseBanner([main, warnedUnread, unread], [{ paused: spend }], NOW)!.moveTo).toBe("Unread");
  });

  it("offers the move button only when a Claude account has room to take the agents", () => {
    const room = [acct("claude-default", "Main", [["5h", 6]]), acct("w", "Work", [["5h", 10]])];
    expect(pauseBanner(room, [{ paused: spend }], NOW)!.moveTo).toBe("Work");
    const unread = [acct("claude-default", "Main", [["5h", 6]]), acct("w", "Spare", null)];
    expect(pauseBanner(unread, [{ paused: spend }], NOW)!.moveTo).toBe("Spare");
    expect(pauseBanner([acct("claude-default", "Main", [["5h", 6]])], [{ paused: spend }], NOW)!.moveTo).toBeUndefined();
    const codex = [acct("codex-default", "Codex", [["5h", 6]], { provider: "codex" }), acct("c2", "Codex 2", [["5h", 1]], { provider: "codex" })];
    expect(pauseBanner(codex, [{ paused: spend, backend: "codex" }], NOW)!.moveTo).toBeUndefined();
  });

  it("keeps a manual move to a 75% account when automatic moves require usage below 70%", () => {
    const accounts = [acct("claude-default", "Main", [["5h", 100]]), acct("w", "Work", [["5h", 75]])];
    const cooks = [{ paused: spend }];
    const manual = pauseBanner(accounts, cooks, NOW, [], 70)!;
    expect(manual.moveTo).toBe("Work");
    expect(manual.text).not.toContain("Yoke is moving");
    expect(manual.text).toContain("Press Move paused agents to move them to “Work”.");

    const unread = pauseBanner(accounts, cooks, NOW, [], null)!;
    expect(unread.moveTo).toBe("Work");
    expect(unread.text).not.toContain("Yoke is moving");
    expect(pauseBanner(accounts, cooks, NOW, [], 0)!.text).toContain("Yoke is moving its agents to “Work”");
  });

  it("names the automatic and button destinations when the stricter cutoff changes the pick", () => {
    const main = acct("claude-default", "Main", [["5h", 100]]);
    const manual = acct("w", "Work", [["5h", 5]], { spend: { used_percent: 75, as_of: NOW } });
    const auto = acct("s", "Spare", [["5h", 30]]);
    const b = pauseBanner([main, manual, auto], [{ paused: spend }], NOW, [], 70)!;
    expect(b.moveTo).toBe("Work");
    expect(b.text).toContain("Yoke is moving its agents to “Spare”, one at a time.");
    expect(b.text).toContain("Press Move paused agents to move them to “Work”.");
  });

  it("keeps the destination below 80% even when automatic switching is set to 95%", () => {
    const accounts = [acct("claude-default", "Main", [["5h", 100]]), acct("w", "Work", [["5h", 80]])];
    const b = pauseBanner(accounts, [{ paused: spend }], NOW, [], 95)!;
    expect(b.moveTo).toBeUndefined();
    expect(b.text).not.toContain("Yoke is moving");
  });

  it("counts only limit errors as limit pauses: a spend or billing limit, not another error that mentions a limit", () => {
    const main = [acct("claude-default", "Main", [["5h", 6]])];
    for (const paused of limitPauseCases.limit) expect(pauseBanner(main, [{ paused, backend: "claude" }], NOW)?.text, paused).toMatch(/^Agents paused: “Main” hit its limit\./);
    for (const paused of limitPauseCases.notLimit) expect(pauseBanner(main, [{ paused, backend: "claude" }], NOW), paused).toBeNull();
    const codex = (said: string) => `${said}\nCodex error: {"message":"You've hit your usage limit. Try again at 3:00 PM."}`;
    expect(pauseBanner([], [{ paused: codex("Done."), backend: "codex" }], NOW)).not.toBeNull();
    expect(pauseBanner([], [{ paused: 'Fixed the usage limit banner.\nCodex error: {"message":"stream disconnected"}', backend: "codex" }], NOW)).toBeNull();
  });

  it("names a remote kitchen's own login, never this Mac's, for a cook with no saved account", () => {
    const main = [acct("claude-default", "Main", [["5h", 6]]), acct("w", "Work", [["5h", 10]])];
    const remote = pauseBanner(main, [{ paused: spend, host: "mini" }, { paused: spend }], NOW)!;
    expect(remote.text).toBe("Agents paused: “The Claude login on mini” hit its limit. 1 agent on it is paused until someone resumes it. 1 more paused on other accounts.");
    expect(pauseBanner(main, [{ paused: spend, host: "local" }], NOW)!.text).toMatch(/^Agents paused: “Main” hit its limit/);
    expect(pauseBanner(main, [{ paused: spend, host: "mini", account: "w" }], NOW)!.text).toMatch(/^Agents paused: “Work” hit its limit/);
    expect(pauseBanner(main, [{ paused: spend, backend: "agy" }], NOW)!.text).toMatch(/^Agents paused: “This Mac's agy login” hit its limit\. 1 agent on it is paused until someone resumes it\.$/);
  });

  it("falls back to the login's name when Accounts hasn't been read", () => {
    expect(pauseBanner([], [{ paused: spend, backend: "codex" }], NOW)!.text).toBe("Agents paused: “This Mac's Codex login” hit its limit. 1 agent on it is paused until someone resumes it.");
  });
});

describe("leadPendingLine", () => {
  const last = { at: NOW - 600, project: "p", cook: "sous", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" };

  it("says a lead move is under way, not done, and nothing for any other result", () => {
    expect(leadPendingLine({ state: "lead_pending" }, last)).toBe("Yoke started moving the lead agent back to “Main”. Its conversation continues there once it resumes.");
    expect(leadPendingLine({ state: "lead_pending" }, null)).toBe("Yoke started moving the lead agent to another account. Its conversation continues there once it resumes.");
    expect(leadPendingLine({ state: "moved" }, last)).toBeNull();
    expect(leadPendingLine(null, last)).toBeNull();
  });
});

describe("movedLine", () => {
  const last = { at: NOW - 600, project: "p", cook: "eng", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" };

  it("names both accounts, and the agent only by a name the person gave it, for a day after the move", () => {
    const names = { given: () => null, project: () => "Yoke" };
    expect(movedLine(last, NOW, names)).toBe("Yoke moved an agent in Yoke from “Main” to “Work” when “Main” hit its limit.");
    expect(movedLine(last, NOW, { ...names, given: () => "Ada" })).toBe("Yoke moved Ada from “Main” to “Work” when “Main” hit its limit.");
    expect(movedLine({ ...last, at: NOW - 24 * HOUR - 1 }, NOW)).toBeNull();
    expect(movedLine(null, NOW)).toBeNull();
    expect(movedLine({ ...last, renamed: "eng-moved" }, NOW, names)).toBe("Yoke moved an agent in Yoke from “Main” to “Work” when “Main” hit its limit. A new agent continues its work there.");
    // A running agent moved at the switch threshold: its account hadn't hit the limit yet.
    expect(movedLine({ ...last, at_percent: 91 }, NOW, names)).toBe("Yoke moved an agent in Yoke from “Main” to “Work” when “Main” reached 91% of its limit.");
    expect(movedLine({ ...last, cook: "sous", at_percent: 90 }, NOW, names)).toBe("Yoke moved the lead agent from “Main” to “Work” when “Main” reached 90% of its limit.");
  });
});

describe("handoffLines", () => {
  const detail = "Check the handover to the new agent. Compare the old agent's interrupted tickets with the new agent's queue before sending them again.";
  const names = { given: (p: { cook: string }) => (p.cook === "ada-cook" ? "Ada" : null), project: (id: string) => (id === "p" ? "Yoke" : "Site") };

  it("says which agents each handover is about, by a name the person gave or their project, never the kitchen name", () => {
    expect(handoffLines([{ at: NOW, detail, project: "p", cook: "eng" }], names)).toEqual([`An agent in Yoke: ${detail}`]);
    expect(handoffLines([{ at: NOW, detail, project: "p", cook: "ada-cook" }], names)).toEqual([`Ada: ${detail}`]);
  });

  it("keeps two agents' identical handover problems as one line that counts them", () => {
    const lines = handoffLines([
      { at: NOW, detail, project: "p", cook: "eng" },
      { at: NOW, detail, project: "p", cook: "qa" },
      { at: NOW, detail, project: "q", cook: "web" },
      { at: NOW, detail, project: "p", cook: "ada-cook" },
    ], names);
    expect(lines).toEqual([`Ada, 2 agents in Yoke, an agent in Site: ${detail}`]);
    expect(lines.join(" ")).not.toMatch(/\b(eng|qa|web|ada-cook)\b/);
  });

  it("keeps a name the person gave exactly as they wrote it", () => {
    const lower = { ...names, given: (p: { cook: string }) => (p.cook === "ada-cook" ? "iPad-bot" : null) };
    expect(handoffLines([{ at: NOW, detail, project: "p", cook: "ada-cook" }], lower)).toEqual([`iPad-bot: ${detail}`]);
  });
});

describe("moveProblem", () => {
  it("keeps the core's plain words and the stop's refusal, and never shows raw output", () => {
    expect(moveProblem({ kind: "failed", message: "command failed: Yoke couldn't move the agent: the agent isn't yours." })).toBe("Yoke couldn't move the agent: the agent isn't yours.");
    expect(moveProblem({ kind: "stopped", message: "Everything is stopped. Resume to move agents." })).toBe("Everything is stopped. Resume to move agents.");
    expect(moveProblem({ kind: "failed", message: "command failed: ssh: connect refused" })).toBe("Yoke couldn't move the agent. Look at the agent in its project, then try again.");
    expect(moveProblem(new Error("boom"))).toBe("Yoke couldn't move the agent. Look at the agent in its project, then try again.");
  });
});

describe("pauseBanner with agents Yoke holds", () => {
  const acct = (id: string, label: string, used: number): AccountView => ({
    id, provider: "claude", label, dir: "", expected_email: null, logged_in: true, email: null, warning: null, tap: true, pending: false,
    meter: { windows: [{ name: "5h", used_percent: used, resets_at: NOW + 3600 }], plan: null, as_of: NOW, source: "kitchen" },
  });
  const accounts = [acct("claude-default", "Main", 100), acct("w", "Work", 5)];
  const cook = (name: string) => ({ paused: "rate_limit: monthly spend limit", project: "p1", name });

  it("never offers to move an agent the person keeps paused, and says so", () => {
    const both = [cook("eng"), cook("qa")];
    const one = pauseBanner(accounts, both, NOW, [], 90, false, [{ project: "p1", cook: "eng" }])!;
    expect(one.text).toContain("You keep 1 of them paused.");
    expect(one.text).toContain("Yoke is moving its agents to “Work”");
    expect(one.moveTo).toBe("Work");
    const all = pauseBanner(accounts, both, NOW, [], 90, false, [{ project: "p1", cook: "eng" }, { project: "p1", cook: "qa" }])!;
    expect(all.text).toBe("Agents paused: “Main” hit its limit. 2 agents on it are paused until someone resumes them. You keep 2 of them paused. Yoke won't move them.");
    expect(all.moveTo).toBeUndefined();
  });

  it("with moving paused agents off, promises no move of its own and offers the button", () => {
    const b = pauseBanner(accounts, [cook("eng")], NOW, [], 90, false, [], false)!;
    expect(b.text).not.toContain("Yoke is moving");
    expect(b.text).toContain("Press Move paused agents to move them to “Work”. Yoke moves paused agents on its own only if you turn that on in Settings → Usage limits.");
    expect(b.moveTo).toBe("Work");
  });

  it("says Yoke is moving them only while one of them isn't held, and else to press the button", () => {
    const both = [cook("eng"), cook("qa")];
    expect(pauseBanner(accounts, both, NOW, [{ project: "p1", cook: "eng" }])!.text).toContain("Yoke is moving its agents to “Work”, one at a time.");
    const held = [{ project: "p1", cook: "eng" }, { project: "p1", cook: "qa" }];
    const b = pauseBanner(accounts, both, NOW, held)!;
    expect(b.text).not.toContain("Yoke is moving");
    expect(b.text).toContain("press Move paused agents to move them to “Work”.");
    expect(b.moveTo).toBe("Work");
    // The same name in another project isn't held.
    expect(pauseBanner(accounts, [cook("eng")], NOW, [{ project: "p2", cook: "eng" }])!.text).toContain("Yoke is moving");
  });

  it("says when Yoke tries again after a move that couldn't start, and that a Move back waits for the person", () => {
    const both = [cook("eng"), cook("qa")];
    const retry = [{ project: "p1", cook: "eng", retry_at: NOW + 1800 }, { project: "p1", cook: "qa", retry_at: NOW + 3000 }];
    expect(pauseBanner(accounts, both, NOW, retry)!.text).toContain("A move didn't start: Yoke tries again on its own in 30 minutes. Press Move paused agents to move them to “Work” now.");
    expect(pauseBanner(accounts, both, NOW, retry.map((h) => ({ ...h, retry_at: NOW + 20 })))!.text).toContain("tries again on its own in a minute.");
    const dotted = [acct("claude-default", "Main", 100), acct("w", "w@example.com", 5)];
    expect(pauseBanner(dotted, both, NOW, retry)!.text).toContain("to move them to “w@example.com” now.");
    const mixed = [retry[0], { project: "p1", cook: "qa" }];
    const text = pauseBanner(accounts, both, NOW, mixed)!.text;
    expect(text).not.toContain("tries again");
    expect(text).toContain("Yoke won't move them on its own after a Move back or a move that needs checking, and waits an hour after a move that couldn't start: press Move paused agents to move them to “Work”.");
  });
});

describe("pausedStillClosed", () => {
  const at = (...ids: string[]) => JSON.stringify(["paused", ids]);
  it("stays closed while every paused account was paused when it was closed, and opens for a new one", () => {
    expect(pausedStillClosed(at("a", "b"), at("a", "b"))).toBe(true);
    expect(pausedStillClosed(at("a", "b"), at("a")), "statuses still loading after a reload").toBe(true);
    expect(pausedStillClosed(at("a"), at("a", "c")), "another account paused since").toBe(false);
    expect(pausedStillClosed(undefined, at("a"))).toBe(false);
    expect(pausedStillClosed("not json", at("a"))).toBe(false);
  });
});

describe("usageStillClosed", () => {
  const at = (episode: number | string, level = "danger", ids = ["a", "b"]) => JSON.stringify([level, ids, episode]);
  it("allows a reset time read a little differently, and nothing else", () => {
    expect(usageStillClosed(at(1798327855), at(1798327856))).toBe(true);
    expect(usageStillClosed(at(1798327855), at(1798327854))).toBe(true);
    expect(usageStillClosed(at(1798327855), at(1798327855 + 5 * 3600)), "the next 5-hour window").toBe(false);
    expect(usageStillClosed(at(1798327855), at(1798327856, "warn")), "another level").toBe(false);
    expect(usageStillClosed(at(1798327855), at(1798327856, "danger", ["a", "c"])), "another account").toBe(false);
    expect(usageStillClosed(at("2027-01"), at("2027-01"))).toBe(true);
    expect(usageStillClosed(at("2027-01"), at("2027-02")), "the next month's spend").toBe(false);
    expect(usageStillClosed(at("2027-01"), at(1798327855)), "spend, then a window").toBe(false);
    expect(usageStillClosed("not json", at(1798327855))).toBe(false);
    expect(usageStillClosed("null", at(1798327855))).toBe(false);
  });

  const key = (name: string, resets: number) => limitBanner([acct("codex-default", "Main", null, { provider: "codex", meter: { windows: [{ name, used_percent: 100, resets_at: resets }], plan: null, as_of: NOW, source: "kitchen" } })], NOW)!.key!;
  it("shows the next window again, however short the windows are", () => {
    expect(usageStillClosed(key("1m", NOW + 30), key("1m", NOW + 31)), "the same window").toBe(true);
    expect(usageStillClosed(key("1m", NOW + 30), key("1m", NOW + 90)), "the next one-minute window").toBe(false);
    expect(usageStillClosed(key("1m", NOW + 30), key("1m", NOW + 35)), "past the drift").toBe(false);
  });
  it("shows a different window again, however close its reset time is", () => {
    expect(usageStillClosed(key("5h", NOW + HOUR), key("7d", NOW + HOUR + 30))).toBe(false);
    expect(usageStillClosed(key("5h", NOW + HOUR), key("7d", NOW + HOUR + 1))).toBe(false);
  });
});

describe("the usage warning's key", () => {
  it("changes when the window resets, and with the calendar month for monthly spend", () => {
    const at = (resets: number) => acct("claude-default", "Main", null, { meter: { windows: [{ name: "5h", used_percent: 100, resets_at: resets }], plan: null, as_of: NOW, source: "kitchen" } });
    expect(limitBanner([at(NOW + HOUR)], NOW)!.key).not.toBe(limitBanner([at(NOW + 6 * HOUR)], NOW)!.key);
    const spend = acct("claude-default", "Main", null, { spend: { used_percent: 100, as_of: NOW } });
    const jan = Date.UTC(2027, 0, 10) / 1000;
    expect(limitBanner([spend], jan)!.key).toBe(limitBanner([spend], jan + 7 * 86_400)!.key);
    expect(limitBanner([spend], jan)!.key).not.toBe(limitBanner([spend], jan + 31 * 86_400)!.key);
  });
});
