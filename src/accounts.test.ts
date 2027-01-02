// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { accountsSection, showsTrust, beginAccountsRead, meterHint, meterSource, showsMeter, span, spendLine, TOKEN_NOT_CANCELLED, tokenDate, tokenLine, usagePercent, windowLine, type AccountView } from "./accounts";

const base: AccountView = {
  id: "claude-default",
  provider: "claude",
  label: "This Mac's Claude login",
  dir: "",
  expected_email: "me@example.com",
  logged_in: true,
  email: "me@example.com",
  warning: null,
  meter: null,
  tap: true,
  pending: false,
};

describe("meter captions", () => {
  it("shows the monthly spend cap's use, unknown after a failed ask, and nothing with no cap", () => {
    const a = { spend: { used_percent: 84.6, as_of: 0 } } as AccountView;
    expect(spendLine(a)).toBe("Monthly spend: 84% used");
    expect(spendLine({ spend: { used_percent: null, as_of: 0 } } as AccountView)).toBe("Monthly spend: unknown");
    expect(spendLine({ spend: null } as AccountView)).toBeNull();
    expect(spendLine({} as AccountView)).toBeNull();
  });

  it("shows used percent and time to reset, and drops a reading once its window resets", () => {
    expect(span(125 * 60)).toBe("2h 5m");
    expect(span(3 * 86400 + 4 * 3600)).toBe("3d 4h");
    expect(windowLine({ name: "5h", used_percent: 23.4, resets_at: 1000 + 7500 }, 1000)).toBe("5h: 23% used, resets in 2h 5m");
    expect(windowLine({ name: "5h", used_percent: 89.9, resets_at: 2000 }, 1000)).toBe("5h: 89% used, resets in 17m");
    expect(windowLine({ name: "5h", used_percent: 104, resets_at: 2000 }, 1000)).toBe("5h: 100% used, resets in 17m");
    expect(windowLine({ name: "7d", used_percent: 90, resets_at: 999 }, 1000)).toBe("7d: reset since the last report");
  });

  it("clamps invalid usage before displaying the percentage", () => {
    expect([-0.1, NaN, Infinity, -Infinity, 89.9, 104].map(usagePercent)).toEqual([0, 0, 0, 0, 89, 100]);
  });

  it("says why there is no meter", () => {
    expect(meterHint({ ...base, logged_in: false, pending: true })).toMatch(/Terminal/);
    expect(meterHint({ ...base, logged_in: false })).toBe("Not signed in");
    expect(meterHint({ ...base, tap: false })).toBe("No data yet");
    expect(meterHint({ ...base, provider: "codex" })).toBe("No data yet");
  });

  it("says signed out, or that the sign-in couldn't be checked, instead of a meter", () => {
    const meter = { windows: [{ name: "7d", used_percent: 3, resets_at: 2000 }], plan: null, as_of: 1000, source: "kitchen" as const };
    const signedIn = { ...base, meter, sign_in: "in" as const };
    const out = { ...signedIn, logged_in: false, sign_in: "out" as const };
    const unchecked = { ...signedIn, logged_in: false, sign_in: "unchecked" as const };
    expect(showsMeter(signedIn)).toBe(true);
    expect([out, unchecked].map(showsMeter)).toEqual([false, false]);
    expect(meterHint(out)).toBe("Signed out");
    expect(meterHint(unchecked)).toBe("Couldn't check sign-in");
    expect(meterHint({ ...out, pending: true })).toMatch(/Terminal/);
  });

  it("says a kitchen reading comes from the agents, and how old a status-line reading is", () => {
    expect(meterSource({ windows: [], plan: null, as_of: 1000, source: "kitchen" }, 1000)).toBe("Reported by your swarm agents");
    expect(meterSource({ windows: [], plan: "pro", as_of: 880, source: "status line" }, 1000)).toBe("As of 2m ago · plan pro");
    const old = 1000 + 2 * 86400 + 21 * 3600;
    expect(meterSource({ windows: [], plan: null, as_of: 1000, source: "status line" }, old)).toBe("Stale: last reported 2d 21h ago");
    expect(meterSource({ windows: [], plan: null, as_of: 1000, source: "kitchen" }, old)).toBe("Reported by your swarm agents");
  });
});

describe("one-year tokens", () => {
  const day = 86400;
  const now = 1_800_000_000;
  const token = (ends: number | null): AccountView => ({ ...base, id: "t", label: "Night shift", dir: "/a/t", keychain: true, token_ends: ends });

  it("says when a token ends, warns 14 days before, and says when it has ended", () => {
    expect(tokenLine({ ...base, dir: "/a/w" }, now)).toBeNull();
    expect(tokenLine(token(now + 200 * day), now)).toEqual({ text: `Runs on a one-year token until ${tokenDate(now + 200 * day)}. Yoke can't ask Claude whether a token still works, so it counts as signed in until then.`, warn: false });
    expect(tokenLine(token(now + 14 * day), now)).toEqual({ text: `Its one-year token ends in 14 days, on ${tokenDate(now + 14 * day)}. Renew it before then.`, warn: true });
    expect(tokenLine(token(now + 3600), now)!.text).toMatch(/^Its one-year token ends in 1 day,/);
    expect(tokenLine(token(now - day), now)).toEqual({ text: `Its one-year token ended on ${tokenDate(now - day)}. Renew it to start agents on this account again.`, warn: true });
    expect(tokenLine(token(null), now)!.text).toBe("Runs on a one-year token. Yoke can't read when it ends from the Keychain.");
  });

  it("offers a token to a Claude folder account and renewal to a token account, not to this Mac's login or Codex", async () => {
    const folder: AccountView = { ...base, id: "w", label: "AmForge", dir: "/a/w", logged_in: false, sign_in: "out" };
    const codex: AccountView = { ...base, id: "x", provider: "codex", label: "Codex", dir: "/a/x" };
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? [base, folder, token(now + 200 * day), codex] : undefined));
    const el = accountsSection(call as never, () => now * 1000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account")).toHaveLength(4));
    const label = (id: string) => el.querySelector(`.account[data-id="${id}"] button.use-token`)?.textContent ?? null;
    expect([label("claude-default"), label("w"), label("t"), label("x")]).toEqual([null, "Use a one-year token", "Renew token", null]);
    // A token from Add agent has no folder login to go back to: Remove is its way out.
    expect(el.querySelector('.account[data-id="t"] button.stop-token')).toBeNull();
    expect(el.querySelector('.account[data-id="t"] .token-line')?.textContent).toMatch(/^Runs on a one-year token until /);
  });

  it("runs the token sign-in for that account in its card, and keeps it through a refresh", async () => {
    vi.useFakeTimers();
    try {
      const folder: AccountView = { ...base, id: "w", label: "AmForge", dir: "/a/w", email: "am@example.com" };
      let saved = false;
      const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "accounts_list") return [saved ? { ...folder, keychain: true, keeps_folder: true, token_ends: now + 365 * day } : folder];
        if (cmd === "account_signin_start") return { state: "starting", provider: "claude" };
        if (cmd === "account_signin_poll") return saved ? { state: "saved", account: { id: "w", provider: "claude", label: "AmForge" }, signed_in_as: "am@example.com" } : { state: "open", provider: "claude", url: "https://claude.ai/oauth/authorize?x=1", code: null };
        return args;
      });
      const el = accountsSection(call as never, () => now * 1000);
      document.body.append(el);
      await vi.advanceTimersByTimeAsync(10);
      el.querySelector<HTMLButtonElement>('.account[data-id="w"] button.use-token')!.click();
      await vi.advanceTimersByTimeAsync(1100);
      expect(call).toHaveBeenCalledWith("account_signin_start", { provider: "claude", account: "w" });
      const panel = () => el.querySelector('.account[data-id="w"] .signin');
      expect(panel()?.textContent).toContain("Sign in as am@example.com.");
      expect(panel()?.textContent).toContain("can't use Remote Control or claude.ai connectors");
      // The 30-second refresh redraws the cards; the sign-in stays and isn't cancelled.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(panel()?.textContent).toContain("Sign in as am@example.com.");
      expect(call).not.toHaveBeenCalledWith("account_signin_cancel");
      saved = true;
      await vi.advanceTimersByTimeAsync(1100);
      expect(panel()?.textContent).toBe("AmForge now runs its agents on a one-year token. The token is for am@example.com. Agents already running switch at their next restart.");
      expect(el.querySelector('.account[data-id="w"] button.use-token')?.textContent).toBe("Renew token");
      expect(el.querySelector('.account[data-id="w"] .token-cancel')?.textContent).toBe(TOKEN_NOT_CANCELLED);
      // Stop using token is the way back, and says what deleting the token doesn't do.
      saved = false;
      expect(el.querySelector('.account[data-id="w"] button.stop-token')!.classList.contains("danger")).toBe(true);
      el.querySelector<HTMLButtonElement>('.account[data-id="w"] button.stop-token')!.click();
      await vi.advanceTimersByTimeAsync(10);
      expect(call).toHaveBeenCalledWith("account_stop_token", { id: "w" });
      expect(el.querySelector(".notice")?.textContent).toBe(`AmForge is back on its folder login. Agents already running switch at their next restart. ${TOKEN_NOT_CANCELLED}`);
      expect(el.querySelector('.account[data-id="w"] button.use-token')?.textContent).toBe("Use a one-year token");
      expect(el.querySelector('.account[data-id="w"] button.stop-token')).toBeNull();
      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("accountsSection", () => {
  it("shows a signed-out account as signed out, with Sign in again, and no meter", async () => {
    const meter = { windows: [{ name: "7d", used_percent: 3, resets_at: 2_000_000 }], plan: null, as_of: 750_000, source: "status line" as const };
    const out: AccountView = { ...base, id: "w", label: "AmForge", dir: "/a/w", logged_in: false, sign_in: "out", meter };
    const odd: AccountView = { ...base, id: "u", label: "Lab", dir: "/a/u", logged_in: false, sign_in: "unchecked", meter };
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? [out, odd] : undefined));
    const el = accountsSection(call as never, () => 1_000_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account")).toHaveLength(2));
    const card = (id: string) => el.querySelector<HTMLElement>(`.account[data-id="${id}"]`)!;
    expect(card("w").querySelector(".meter.signed-out")?.textContent).toBe("Signed out");
    expect(card("w").textContent).not.toMatch(/3% used/);
    expect(card("u").textContent).toContain("Couldn't check sign-in");
    expect(card("u").textContent).not.toContain("Sign in again");
    [...card("w").querySelectorAll("button")].find((b) => b.textContent === "Sign in again")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("account_sign_in_again", { id: "w" }));
  });

  it("publishes the initial accounts and the list read after a successful change", async () => {
    const work = { ...base, id: "w", label: "Work", dir: "/a/w" };
    let list = [base, work];
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "account_remove") list = [base];
      if (cmd === "accounts_list") return list;
      return undefined;
    });
    const onRead = vi.fn();
    const beforeInitial = beginAccountsRead();
    const el = accountsSection(call as never, () => 1_000_000, onRead);
    await vi.waitFor(() => expect(onRead).toHaveBeenNthCalledWith(1, [base, work], beforeInitial + 1));
    const bannerRead = beginAccountsRead();
    const remove = [...el.querySelectorAll("button")].find((b) => b.textContent === "Remove")!;
    remove.click();
    await vi.waitFor(() => expect(onRead).toHaveBeenNthCalledWith(2, [base], bannerRead + 1));
    expect(call.mock.calls).toEqual([["accounts_list"], ["account_remove", { id: "w" }], ["accounts_list"]]);
  });

  it("ignores an older settings read that finishes after a newer one", async () => {
    const work = { ...base, id: "w", label: "Work", dir: "/a/w", tap: false };
    const pending: ((accounts: AccountView[]) => void)[] = [];
    let reads = 0;
    const call = vi.fn((cmd: string) => {
      if (cmd !== "accounts_list") return undefined;
      if (reads++ === 0) return [work];
      return new Promise<AccountView[]>((resolve) => pending.push(resolve));
    });
    const onRead = vi.fn();
    const el = accountsSection(call as never, () => 1_000_000, onRead);
    await vi.waitFor(() => expect(onRead).toHaveBeenCalledTimes(1));
    const meter = [...el.querySelectorAll("button")].find((b) => b.textContent === "Meter sessions outside swarms")!;
    meter.click();
    meter.click();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const updated = { ...work, tap: true };
    pending[1]([updated]);
    await vi.waitFor(() => expect(onRead).toHaveBeenNthCalledWith(2, [updated], expect.any(Number)));
    pending[0]([work]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onRead).toHaveBeenCalledTimes(2);
    expect(el.textContent).not.toContain("Meter sessions outside swarms");
  });

  it("renders each account's meter, warning and actions from accounts_list", async () => {
    const list: AccountView[] = [
      { ...base, meter: { windows: [{ name: "5h", used_percent: 89.9, resets_at: 2_000 }], plan: null, as_of: 900, source: "status line" } },
      { ...base, id: "w", label: "Work", dir: "/a/w", tap: false, warning: "This account is now signed in as x@y.z, not me@example.com. If that's right, press Use x@y.z." },
    ];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(2));
    const [mine, work] = [...el.querySelectorAll(".account")];
    expect(mine.querySelector("[role=meter]")?.getAttribute("aria-valuenow")).toBe("89");
    expect(mine.textContent).toContain("5h: 89% used, resets in 17m");
    expect(mine.textContent).toContain("As of 2m ago");
    expect(mine.textContent).not.toContain("Remove");
    expect(work.querySelector(".warn")?.textContent).toContain("x@y.z");
    expect(mine.textContent).not.toContain("Meter sessions outside swarms");
    expect(work.textContent).toContain("Swarm agents report this account's usage on their own.");
    expect(work.textContent).toContain("Yoke can add a status line to /a/w/settings.json.");
    const optIn = [...work.querySelectorAll("button")].find((b) => b.textContent === "Meter sessions outside swarms")!;
    expect(optIn.classList.contains("primary")).toBe(false);
    optIn.click();
    await vi.waitFor(() => expect((call as unknown as { mock: { calls: unknown[][] } }).mock.calls).toContainEqual(["account_meter_on", { id: "w" }]));
    await vi.waitFor(() => expect(el.querySelector(".notice")?.textContent).toBe("Added a status line to /a/w/settings.json."));
  });

  it("lets agents work in projects unless asked to ask first, and says what each button does", async () => {
    let list: AccountView[] = [base, { ...base, id: "w", label: "Work", dir: "/a/w", trust_projects: true }, { ...base, id: "n", label: "New", dir: "/a/n" }, { ...base, id: "k", label: "Token", dir: "/a/k", keychain: true }];
    const call = vi.fn(async (cmd: string, args?: { allow?: boolean }) => {
      if (cmd === "account_trust") list = list.map((a) => (a.id === "w" ? { ...a, trust_projects: args!.allow } : a));
      return cmd === "accounts_list" ? list : undefined;
    }) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(4));
    const buttons = (id: string) => [...el.querySelectorAll<HTMLButtonElement>(`.account[data-id="${id}"] button`)];
    const labels = (id: string) => buttons(id).map((b) => b.textContent);
    for (const a of list) expect(labels(a.id)).not.toContain("Allow");
    for (const a of list) expect(labels(a.id)).not.toContain("Not now");
    expect(labels(base.id)).not.toContain("Ask before working in each project");
    expect(labels("k")).not.toContain("Ask before working in each project");
    const line = (id: string) => el.querySelector(`.account[data-id="${id}"] .trust p`)?.textContent;
    // What Yoke couldn't save yet isn't claimed.
    expect(el.querySelector('.account[data-id="n"]')?.textContent).toContain("Agents on this account may stop and wait for you once in each project. Yoke hasn't saved your projects to it yet.");
    expect(line("w")).toBe("Agents on this account start work in your projects without asking. Press this and they'll stop and wait for you once in each project where you haven't answered Claude yet.");
    buttons("w").find((b) => b.textContent === "Ask before working in each project")!.click();
    await vi.waitFor(() => expect(labels("w")).toContain("Work in projects without asking"));
    expect(call).toHaveBeenCalledWith("account_trust", { id: "w", allow: false });
    expect(line("w")).toBe("Agents on this account stop and wait for you once in each project. Press this and they'll start work without asking.");
    expect(el.querySelector(".notice")?.textContent).toBe("Agents on Work will stop and wait for you once in each project where you haven't answered Claude yet.");
    buttons("w").find((b) => b.textContent === "Work in projects without asking")!.click();
    await vi.waitFor(() => expect(labels("w")).toContain("Ask before working in each project"));
    expect(call).toHaveBeenCalledWith("account_trust", { id: "w", allow: true });
    expect(el.querySelector(".notice")?.textContent).toBe("Agents on Work can now work in your projects without asking.");
    expect(el.textContent).not.toMatch(/trust/i);
  });

  it("clears a pending sign-in within a second or so of it finishing, and then stops asking", async () => {
    vi.useFakeTimers();
    try {
      let done = false;
      const call = vi.fn(async (cmd: string) =>
        cmd === "account_pending_done" ? done : [{ ...base, id: "w", label: "Work", dir: "/a/w", logged_in: done, pending: !done, meter: null }],
      );
      const el = accountsSection(call as never, () => 1_000_000);
      document.body.append(el);
      const asked = () => call.mock.calls.filter(([c]) => c === "account_pending_done").length;
      await vi.advanceTimersByTimeAsync(2500);
      expect(el.textContent).toContain("Waiting for the sign-in in Terminal…");
      expect(asked()).toBe(2);
      done = true;
      await vi.advanceTimersByTimeAsync(1000);
      expect(el.textContent).not.toContain("Waiting for the sign-in in Terminal…");
      await vi.advanceTimersByTimeAsync(5000);
      expect(asked()).toBe(3);
      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows project trust only for a Claude login in its own folder", () => {
    expect(showsTrust({ ...base, dir: "/a/w" })).toBe(true);
    expect(showsTrust(base)).toBe(false);
    expect(showsTrust({ ...base, dir: "/a/k", keychain: true })).toBe(false);
    expect(showsTrust({ ...base, dir: "/a/c", provider: "codex" })).toBe(false);
    // Not signed in yet: nothing to trust until Claude's own sign-in is there.
    expect(showsTrust({ ...base, dir: "/a/w", logged_in: false })).toBe(false);
    // Signed out: trust already given can still be taken back.
    expect(showsTrust({ ...base, dir: "/a/w", logged_in: false, trust_projects: true })).toBe(true);
  });

  it("warns about a likely duplicate and keeps it on request", async () => {
    const list: AccountView[] = [base, { ...base, id: "d", label: "Personal Max", dir: "/a/d", duplicate_of: "This Mac's Claude login" }];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(2));
    const [mine, dup] = [...el.querySelectorAll(".account")];
    expect(mine.querySelector(".warn")).toBeNull();
    expect(dup.querySelector(".warn")?.textContent).toBe("Looks like a duplicate of This Mac's Claude login.");
    expect([...dup.querySelectorAll("button")].map((b) => b.textContent)).toContain("Remove");
    [...dup.querySelectorAll("button")].find((b) => b.textContent === "Keep both")!.click();
    await vi.waitFor(() => expect((call as unknown as { mock: { calls: unknown[][] } }).mock.calls).toContainEqual(["account_keep_duplicate", { id: "d" }]));
    await vi.waitFor(() => expect(el.querySelector(".notice")?.textContent).toBe("Kept Personal Max."));
  });

  it("lists this Mac's login once when it is signed in to a saved account", async () => {
    const list: AccountView[] = [
      { ...base, same_login_as: "Personal" },
      { ...base, id: "p", label: "Personal", dir: "/a/p", mac_login: true },
      { ...base, id: "w", label: "Work", dir: "/a/w", email: "w@x.com" },
    ];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(2));
    expect([...el.querySelectorAll<HTMLElement>(".account")].map((a) => a.dataset.id)).toEqual(["p", "w"]);
    expect(el.querySelector('.account[data-id="p"] .mac-login')?.textContent).toBe("This Mac's own Claude login is signed in to this account too.");
    expect(el.querySelector('.account[data-id="w"] .mac-login')).toBeNull();
  });

  it("keeps this Mac's working login on its own card beside a saved account that reads signed out", async () => {
    const list: AccountView[] = [
      { ...base, same_login_as: "Personal", sign_in: "in" },
      { ...base, id: "p", label: "Personal", dir: "/a/p", mac_login: true, sign_in: "out", logged_in: false },
    ];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(2));
    expect(el.querySelector(".mac-login")).toBeNull();
  });

  it("names a renamed Mac login on the card it is folded into", async () => {
    const list: AccountView[] = [
      { ...base, label: "Studio", same_login_as: "Personal" },
      { ...base, id: "p", label: "Personal", dir: "/a/p", mac_login: true },
    ];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(1));
    expect(el.querySelector(".mac-login")?.textContent).toBe("This Mac's own Claude login (Studio) is signed in to this account too.");
  });

  it("offers the status line for this Mac's own login, not the saved folder, on the card it is folded into", async () => {
    const list: AccountView[] = [
      { ...base, same_login_as: "Personal", tap: false },
      { ...base, id: "p", label: "Personal", dir: "/a/p", mac_login: true, tap: false },
    ];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(1));
    const offer = el.querySelector(".tap-offer")?.textContent ?? "";
    expect(offer).toContain("sessions you start yourself with plain claude on this Mac");
    expect(offer).toContain("this Mac's own login, ~/.claude/settings.json");
    expect(offer).not.toContain("/a/p");
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Meter sessions outside swarms")!.click();
    await vi.waitFor(() => expect((call as unknown as { mock: { calls: unknown[][] } }).mock.calls).toContainEqual(["account_meter_on", { id: "claude-default" }]));
    await vi.waitFor(() => expect(el.querySelector(".notice")?.textContent).toBe("Added a status line to ~/.claude/settings.json."));
    // Once this Mac's login has its status line, the card offers none, whatever the saved folder has.
    list[0] = { ...list[0], tap: true };
    const again = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(again.querySelectorAll(".account").length).toBe(1));
    expect(again.querySelector(".tap-offer")).toBeNull();
    expect(again.textContent).not.toContain("Meter sessions outside swarms");
  });

  it("keeps this Mac's login on its own card while its sign-in reads signed out", async () => {
    const list: AccountView[] = [
      { ...base, same_login_as: "Personal", sign_in: "out", logged_in: false },
      { ...base, id: "p", label: "Personal", dir: "/a/p", mac_login: true },
    ];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(2));
    expect(el.querySelector(".mac-login"), "no claim that the signed-out login is on Personal").toBeNull();
  });

  it("draws an empty meter, not a sentence, for an account with no reading yet", async () => {
    const list: AccountView[] = [{ ...base, id: "codex-default", provider: "codex", label: "This Mac's Codex login", meter: null }];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelector(".account")).not.toBeNull());
    const bar = el.querySelector(".account [role=meter]");
    expect(bar?.classList.contains("empty")).toBe(true);
    expect(bar?.getAttribute("aria-valuenow")).toBe("0");
    expect(bar?.getAttribute("aria-valuetext")).toBe("No data yet");
    expect(el.querySelector(".account .meter")?.textContent).toBe("No data yet");
  });

  it("starts each account with its provider's mark", async () => {
    const list: AccountView[] = [base, { ...base, id: "codex-default", provider: "codex", label: "This Mac's Codex login" }];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(2));
    const heads = [...el.querySelectorAll(".account-head")];
    for (const head of heads) expect(head.firstElementChild?.matches(".product-icon[aria-hidden=true]")).toBe(true);
    const marks = heads.map((head) => head.querySelector(".product-icon svg")?.outerHTML);
    expect(marks[0]).toBeTruthy();
    expect(marks[0]).not.toBe(marks[1]);
  });

  it("accepts a folder's new login from its warning", async () => {
    const list: AccountView[] = [{ ...base, email: "x@y.z", warning: "This account is now signed in as x@y.z, not me@example.com. If that's right, press Use x@y.z." }];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelector(".warn")).not.toBeNull());
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Use x@y.z")!.click();
    await vi.waitFor(() => expect((call as unknown as { mock: { calls: unknown[][] } }).mock.calls).toContainEqual(["account_accept", { id: "claude-default" }]));
  });

  it("tells you to close the Terminal sign-in when removing an account still signing in", async () => {
    const list: AccountView[] = [{ ...base, id: "p", label: "Work", dir: "/a/p", logged_in: false, email: null, pending: true }];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    await vi.waitFor(() => expect(el.querySelector(".account")).not.toBeNull());
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Remove")!.click();
    await vi.waitFor(() => expect(el.querySelector(".notice")?.textContent).toBe("Removed Work. Its login stays in /a/p. Close its Terminal sign-in window first."));
  });

  it("a rename cancelled with Escape isn't saved when its field then loses focus", async () => {
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? [{ ...base }] : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelector(".account")).not.toBeNull());
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Rename")!.click();
    const input = el.querySelector<HTMLInputElement>("input.rename")!;
    input.value = "Not this";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    input.dispatchEvent(new FocusEvent("blur"));
    await new Promise((r) => setTimeout(r, 0));
    expect((call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([c]) => c === "account_rename")).toEqual([]);
    expect(el.querySelector(".account-head b")?.textContent).toBe("This Mac's Claude login");
    el.remove();
  });

  it("saves a new name on Return, not on the one that takes an input method's word", async () => {
    const call = vi.fn(async (cmd: string, _args?: unknown) => (cmd === "accounts_list" ? [{ ...base }] : undefined));
    const el = accountsSection(call as never, () => 1_000_000);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelector(".account")).not.toBeNull());
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Rename")!.click();
    const input = el.querySelector<HTMLInputElement>("input.rename")!;
    const press = (key: string, keyCode = 0) => input.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode, bubbles: true }));
    input.value = "仕事";
    press("Enter", 229);
    press("Escape", 229);
    expect(input.isConnected).toBe(true);
    press("Enter");
    await vi.waitFor(() => expect(call.mock.calls.filter(([c]) => c === "account_rename")).toEqual([["account_rename", { id: "claude-default", label: "仕事" }]]));
    el.remove();
  });

  it("holds a refresh back while a press is down, and shows it after the click", async () => {
    const list: AccountView[] = [{ ...base, id: "w", label: "Work", dir: "/a/w", tap: false }];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const onRead = vi.fn();
    const el = accountsSection(call, () => 1_000_000, onRead);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelector(".account")).not.toBeNull());
    const meter = [...el.querySelectorAll("button")].find((b) => b.textContent === "Meter sessions outside swarms")!;
    meter.click();
    await vi.waitFor(() => expect(el.querySelector(".notice")).not.toBeNull());
    const rename = [...el.querySelectorAll("button")].find((b) => b.textContent === "Rename")!;
    el.dispatchEvent(new Event("pointerdown"));
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Meter sessions outside swarms")!.click();
    const loads = () => (call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([c]) => c === "accounts_list").length;
    await vi.waitFor(() => expect(loads()).toBe(3));
    await new Promise((r) => setTimeout(r, 0));
    expect(rename.isConnected).toBe(true);
    expect(onRead).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event("pointerup"));
    expect(rename.isConnected).toBe(true);
    rename.click();
    expect(onRead).toHaveBeenCalledTimes(2);
    el.querySelector<HTMLInputElement>("input.rename")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(rename.isConnected).toBe(false));
    await vi.waitFor(() => expect(onRead).toHaveBeenCalledTimes(3));
    el.remove();
  });

  it("keeps focus on the same button across a redraw", async () => {
    const list: AccountView[] = [base, { ...base, id: "w", label: "Work", dir: "/a/w", tap: false }];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(2));
    const work = () => el.querySelectorAll(".account")[1];
    const meter = [...work().querySelectorAll("button")].find((b) => b.textContent === "Meter sessions outside swarms")!;
    meter.focus();
    meter.click();
    await vi.waitFor(() => expect(meter.isConnected).toBe(false));
    expect(document.activeElement?.textContent).toBe("Meter sessions outside swarms");
    expect(work().contains(document.activeElement)).toBe(true);
    el.remove();
  });

  it("a cancelled press doesn't hold back later redraws", async () => {
    const list: AccountView[] = [{ ...base, id: "w", label: "Work", dir: "/a/w", tap: false }];
    const call = vi.fn(async (cmd: string) => (cmd === "accounts_list" ? list : undefined)) as never;
    const el = accountsSection(call, () => 1_000_000);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelector(".account")).not.toBeNull());
    el.dispatchEvent(new Event("pointerdown"));
    window.dispatchEvent(new Event("pointercancel"));
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Meter sessions outside swarms")!.click();
    await vi.waitFor(() => expect(el.querySelector(".notice")?.textContent).toBe("Added a status line to /a/w/settings.json."));
    el.remove();
  });

  it("renames any account in place: Enter or leaving saves, Escape and a blank or unchanged name don't", async () => {
    const list: AccountView[] = [base, { ...base, id: "w", label: "Work", dir: "/a/w", tap: false }];
    let fail = false;
    const call = vi.fn(async (cmd: string, args: { id: string; label: string }) => {
      if (cmd === "account_rename" && fail) throw { kind: "store", message: "settings: Name the account" };
      if (cmd === "account_rename") list.find((x) => x.id === args.id)!.label = args.label;
      return cmd === "accounts_list" ? list.map((x) => ({ ...x })) : undefined;
    }) as never;
    const calls = () => (call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([c]) => c === "account_rename");
    const el = accountsSection(call, () => 1_000_000);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelectorAll(".account").length).toBe(2));
    const mine = () => el.querySelectorAll(".account")[0];
    const rename = () => [...mine().querySelectorAll("button")].find((b) => b.textContent === "Rename")!.click();
    const field = () => mine().querySelector<HTMLInputElement>(".account-head input.rename")!;
    const name = () => mine().querySelector(".account-head b")?.textContent;
    const key = (k: string) => field().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));

    rename();
    expect(field().value).toBe("This Mac's Claude login");
    expect(document.activeElement).toBe(field());
    field().value = "Changed my mind";
    const outside = vi.fn();
    el.addEventListener("keydown", outside);
    key("Escape");
    expect(outside).not.toHaveBeenCalled();
    expect(name()).toBe("This Mac's Claude login");

    for (const typed of ["This Mac's Claude login", "   "]) {
      rename();
      field().value = typed;
      key("Enter");
    }
    expect(calls()).toEqual([]);
    expect(name()).toBe("This Mac's Claude login");

    // A refresh while typing (here, another account's action) keeps the field and what's in it.
    rename();
    field().value = "Personal";
    [...el.querySelectorAll(".account")[1].querySelectorAll("button")].find((b) => b.textContent === "Meter sessions outside swarms")!.click();
    await vi.waitFor(() => expect((call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([c]) => c === "accounts_list").length).toBe(2));
    expect(field().value).toBe("Personal");

    // Enter shows the new name at once, without a redraw that would replace the card's buttons,
    // and hands focus back to the card's Rename button.
    const remove = mine().querySelector("button");
    field().value = "  Personal Max ";
    key("Enter");
    expect(name()).toBe("Personal Max");
    expect(remove?.isConnected).toBe(true);
    expect(document.activeElement?.textContent).toBe("Rename");
    expect(mine().contains(document.activeElement)).toBe(true);
    await vi.waitFor(() => expect(calls()).toEqual([["account_rename", { id: "claude-default", label: "Personal Max" }]]));
    // The refresh put off during the edit shows afterwards, and keeps the new name although it
    // replaced the list the card was drawn from.
    await vi.waitFor(() => expect(el.querySelector(".notice")?.textContent).toBe("Added a status line to /a/w/settings.json."));
    expect(name()).toBe("Personal Max");
    expect(document.activeElement?.textContent).toBe("Rename");
    expect(mine().contains(document.activeElement)).toBe(true);
    [...el.querySelectorAll(".account")[1].querySelectorAll("button")].find((b) => b.textContent === "Rename")!.click();
    expect(name()).toBe("Personal Max");
    el.querySelector<HTMLInputElement>("input.rename")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    // Leaving the field saves too.
    rename();
    field().value = "Max";
    field().dispatchEvent(new FocusEvent("blur"));
    await vi.waitFor(() => expect(calls()).toContainEqual(["account_rename", { id: "claude-default", label: "Max" }]));

    // A refused name goes back to the saved one, with the reason.
    fail = true;
    rename();
    field().value = "Nope";
    key("Enter");
    await vi.waitFor(() => expect(el.querySelector(".notice")?.textContent).toBe("Name the account."));
    expect(name()).toBe("Max");
    el.remove();
  });
});
