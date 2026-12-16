import { describe, expect, it } from "vitest";
import type { AccountView } from "./accounts";
import limitPauseCases from "./limitPauseCases.json";
import { limitBanner, movedLine, moveProblem, pauseBanner, worstWindow } from "./limitBannerLogic";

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
    expect(b.text).toBe("Claude account “Main” is at 91% of its monthly spend limit. Agents on it pause at 100% and stay paused until someone resumes them. “Work” is also signed in and has room.");
    expect(limitBanner([acct("a", "Main", null, spend(96))], NOW)?.level).toBe("danger");
    expect(limitBanner([acct("a", "Main", [["5h", 10]], spend(null))], NOW)).toBeNull();
    expect(limitBanner([acct("a", "Main", [["5h", 85]], spend(50))], NOW)!.text).toContain("of its 5-hour limit");
    // A full cap leaves no room to move agents to.
    const full = limitBanner([acct("a", "Main", [["5h", 96]]), acct("w", "Work", [["5h", 5]], spend(99))], NOW)!;
    expect(full.text).not.toContain("“Work” is also signed in and has room");
  });

  it("says Yoke will stop soon when there is no other account to use", () => {
    const b = limitBanner([acct("a", "Main", [["5h", 20], ["7d", 96.2]])], NOW);
    expect(b).toEqual({
      level: "danger",
      text: "Claude account “Main” is at 96% of its weekly limit. Agents on it pause at 100% and stay paused until someone resumes them. The limit resets in 2h. There's no other Claude account with room, so Yoke will stop working soon. Add one in Settings → Accounts.",
    });
  });

  it("at 80% says agents keep working, without warning of a stop", () => {
    const b = limitBanner([acct("a", "Main", [["5h", 81]])], NOW)!;
    expect(b.text).toContain("Agents keep working; at 100% they pause until someone resumes them. The limit resets in 2h.");
    expect(b.text).not.toContain("stop working");
    expect(b.text).not.toContain("until it resets");
    expect(b.text).toContain("There's no other Claude account signed in: add one in Settings → Accounts.");
  });

  it("at 80% doesn't say no other account is signed in when the others are just as full", () => {
    const b = limitBanner([acct("a", "Main", [["5h", 81]]), acct("b", "Work", [["5h", 88]])], NOW)!;
    expect(b.level).toBe("info");
    expect(b.text).toContain("Other signed-in Claude accounts are at 80% or more too.");
    expect(b.text).not.toContain("no other Claude account signed in");
  });

  it("names another signed-in account of the same kind that has room", () => {
    const b = limitBanner([acct("a", "Main", [["5h", 91]]), acct("b", "Work Max", [["5h", 30]])], NOW)!;
    expect(b.text).toContain("“Work Max” is also signed in and has room.");
    expect(b.text).not.toContain("stop working");
  });

  it("doesn't claim room it can't see, and ignores other kinds and signed-out accounts", () => {
    const unread = limitBanner([acct("a", "Main", [["5h", 91]]), acct("b", "Spare", null)], NOW)!;
    expect(unread.text).toContain("“Spare” is also signed in; its usage isn't known yet.");
    const busy = limitBanner([acct("a", "Main", [["5h", 91]]), acct("b", "Spare", [["5h", 85]])], NOW)!;
    expect(busy.text).toContain("Yoke will stop working soon");
    const codex = acct("c", "Codex Pro", [["5h", 5]], { provider: "codex" });
    const out = acct("d", "Old", [["5h", 5]], { logged_in: false });
    expect(limitBanner([acct("a", "Main", [["5h", 91]]), codex, out], NOW)!.text).toContain("Yoke will stop working soon");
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

describe("pauseBanner", () => {
  const spend = "rate_limit: You've hit your monthly spend limit · your weekly limit resets 3pm";

  it("says agents paused on the account kitchen's limit pause names, in red", () => {
    const b = pauseBanner([acct("claude-default", "Main", [["5h", 6]])], [{ paused: spend, backend: "claude" }], NOW);
    expect(b).toEqual({
      level: "danger",
      text: "Agents paused: “Main” hit its limit. 1 agent on it is paused until someone resumes it. There's no other Claude account with room, so Yoke will stop working soon. Add one in Settings → Accounts.",
    });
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

describe("movedLine", () => {
  const last = { at: NOW - 600, project: "p", cook: "eng", from: "claude-default", from_label: "Main", to: "w", to_label: "Work" };

  it("names the agent and both accounts for a day after the move", () => {
    expect(movedLine(last, NOW)).toBe("Yoke moved eng from “Main” to “Work” when “Main” hit its limit.");
    expect(movedLine({ ...last, at: NOW - 24 * HOUR - 1 }, NOW)).toBeNull();
    expect(movedLine(null, NOW)).toBeNull();
    expect(movedLine({ ...last, renamed: "eng-moved" }, NOW)).toBe("Yoke moved eng from “Main” to “Work” when “Main” hit its limit. It continues there as eng-moved.");
    // A running agent moved at the switch threshold: its account hadn't hit the limit yet.
    expect(movedLine({ ...last, at_percent: 91 }, NOW)).toBe("Yoke moved eng from “Main” to “Work” when “Main” reached 91% of its limit.");
    expect(movedLine({ ...last, cook: "sous", at_percent: 90 }, NOW)).toBe("Yoke moved the lead agent from “Main” to “Work” when “Main” reached 90% of its limit.");
  });
});

describe("moveProblem", () => {
  it("keeps the core's plain words and the stop's refusal, and never shows raw output", () => {
    expect(moveProblem({ kind: "failed", message: "command failed: Yoke couldn't move the agent: eng isn't your agent." })).toBe("Yoke couldn't move the agent: eng isn't your agent.");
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
});
