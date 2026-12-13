// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = { state: { role: "host", projects: [] } };
vi.mock("./app", () => app);

const { onePasswordSection, WAITING_MS } = await import("./onePassword");

const a = { user_uuid: "AAA", email: "a@x.com", url: "x.1password.com" };
const b = { user_uuid: "BBB", email: "b@y.com", url: "y.1password.com" };
const vaults = [
  { id: "v1", name: "Private" },
  { id: "v2", name: "Backups" },
];
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

type Saved = { account: string; vault: { id: string; name: string } } | null;
let saved: Saved = null;
let statusDelay = 0;
let vaultsFail = false;
/** Only account `a` is signed in. */
let oneAccount = false;
const calls: [string, unknown][] = [];
const call = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
  calls.push([cmd, args]);
  if (cmd === "op_status") {
    if (statusDelay) await new Promise((r) => setTimeout(r, statusDelay));
    if (oneAccount) return { state: "ready", account: a, choice: saved, accounts: [a], chosen_account_missing: false };
    if (saved) return { state: "ready", account: [a, b].find((x) => x.user_uuid === saved!.account), choice: saved, accounts: [a, b], chosen_account_missing: false };
    return { state: "account_ambiguous", accounts: [a, b], choice: null, chosen_account_missing: false };
  }
  if (cmd === "op_vaults") {
    if (vaultsFail) throw { kind: "failed", message: "1Password didn't answer in time" };
    return vaults;
  }
  if (cmd === "op_choose") {
    const before = saved;
    saved = (args!.choice as typeof saved) ?? null;
    return before;
  }
  throw new Error(cmd);
});

const base = call.getMockImplementation()!;
const button = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find((x) => x.textContent === label)!;

describe("Settings > 1Password", () => {
  beforeEach(() => {
    saved = null;
    statusDelay = 0;
    vaultsFail = false;
    oneAccount = false;
    calls.length = 0;
    app.state.role = "host";
  });
  afterEach(() => {
    call.mockImplementation(base);
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("isn't shown in a guest's window", () => {
    app.state.role = "guest";
    expect(onePasswordSection(call as never)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("picks an account, then a vault, saves both, and Undo puts back what was there", async () => {
    const el = onePasswordSection(call as never)!;
    document.body.append(el);
    await flush();
    expect(el.textContent).toContain("More than one 1Password account is signed in");
    const accounts = el.querySelector<HTMLSelectElement>('select[name="op_account"]')!;
    expect([...accounts.options].map((o) => o.textContent)).toEqual(["a@x.com (x.1password.com)", "b@y.com (y.1password.com)"]);
    accounts.value = "BBB";
    button(el, "Use this account").click();
    await flush();
    expect(calls).toContainEqual(["op_vaults", { account: "BBB" }]);
    const vault = el.querySelector<HTMLSelectElement>('select[name="op_vault"]')!;
    expect([...vault.options].map((o) => o.textContent)).toEqual(["Private", "Backups"]);
    vault.value = "v2";
    button(el, "Use this vault").click();
    await flush();
    expect(calls).toContainEqual(["op_choose", { choice: { account: "BBB", vault: { id: "v2", name: "Backups" } } }]);
    expect(el.querySelector(".op-ready")!.textContent).toBe("Backups go to the vault Backups in b@y.com (y.1password.com).");
    expect(el.textContent).toContain("Backups will go to Backups.");

    button(el, "Undo").click();
    await flush();
    expect(calls.at(-2)).toEqual(["op_choose", { choice: null }]);
    expect(saved).toBeNull();
    expect(el.textContent).toContain("No vault is chosen now.");
    expect(el.querySelector('select[name="op_account"]')).not.toBeNull();
    expect([...el.querySelectorAll("button")].some((x) => x.textContent === "Undo")).toBe(false);
  });

  it("changing a saved vault and undoing it goes back to the first vault", async () => {
    saved = { account: "AAA", vault: { id: "v1", name: "Private" } };
    const el = onePasswordSection(call as never)!;
    await flush();
    button(el, "Change").click();
    await flush();
    const accounts = el.querySelector<HTMLSelectElement>('select[name="op_account"]')!;
    expect(accounts.value).toBe("AAA");
    button(el, "Use this account").click();
    await flush();
    el.querySelector<HTMLSelectElement>('select[name="op_vault"]')!.value = "v2";
    button(el, "Use this vault").click();
    await flush();
    expect(saved).toEqual({ account: "AAA", vault: { id: "v2", name: "Backups" } });
    button(el, "Undo").click();
    await flush();
    expect(saved).toEqual({ account: "AAA", vault: { id: "v1", name: "Private" } });
    expect(el.textContent).toContain("Backups go to Private again.");
  });

  it("a vault change forgets the old vault's rows and its backups' Undo, and keeps a restore's Undo", async () => {
    saved = { account: "AAA", vault: { id: "v1", name: "Private" } };
    app.state.projects = [{ id: "p1", name: "Yoke", kitchen: { host: "local" } }] as never;
    // The rows the vault saved when env_list was called.
    const inVault = (v: string) => (v === "v1" ? "backed_up" : "never_backed_up");
    call.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "env_list") {
        calls.push([cmd, args]);
        return { git: "repo", rows: [{ path: ".env", state: inVault(saved!.vault.id), ignored: true, updated_at: null }] };
      }
      if (cmd === "env_backup") {
        calls.push([cmd, args]);
        return [{ path: "a/.env", outcome: { kind: "created", item: "it1", version: 1 } }];
      }
      if (cmd === "env_restore") {
        calls.push([cmd, args]);
        return [{ path: "b/.env", outcome: { kind: "restored", sha256: "s", replaced: false, excluded: [] } }];
      }
      return base(cmd, args);
    });
    try {
      const el = onePasswordSection(call as never)!;
      await flush();
      button(el, "Check .env files").click();
      await flush();
      expect(el.querySelector('li[data-path=".env"]')!.textContent).toContain("Backed up");
      // A first backup (Undo archives in this vault) and a restore (Undo is on this Mac only).
      call.mockClear();
      const more = { git: "repo", rows: [
        { path: ".env", state: "backed_up", ignored: true, updated_at: null },
        { path: "a/.env", state: "never_backed_up", ignored: true, updated_at: null },
        { path: "b/.env", state: "only_in_vault", ignored: null, updated_at: null },
      ] };
      const list = call.getMockImplementation()!;
      call.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => (cmd === "env_list" ? more : list(cmd, args)));
      button(el, "Check again").click();
      await flush();
      el.querySelector<HTMLButtonElement>('button[aria-label="Back up a/.env"]')!.click();
      await flush();
      el.querySelector<HTMLButtonElement>('button[aria-label="Restore b/.env"]')!.click();
      await flush();
      call.mockImplementation(list);
      expect(el.querySelector('button[aria-label="Undo the backup of a/.env"]')).not.toBeNull();
      expect(el.querySelector('button[aria-label="Undo the restore of b/.env"]')).not.toBeNull();

      button(el, "Change").click();
      await flush();
      button(el, "Use this account").click();
      await flush();
      el.querySelector<HTMLSelectElement>('select[name="op_vault"]')!.value = "v2";
      button(el, "Use this vault").click();
      await flush();
      expect(el.textContent).toContain("Backups go to the vault Backups");
      // Nothing from Private is shown as this vault's.
      expect(el.querySelector('li[data-path=".env"]')).toBeNull();
      expect(el.querySelector('button[aria-label="Undo the backup of a/.env"]')).toBeNull();
      expect(el.querySelector('button[aria-label="Undo the restore of b/.env"]')).not.toBeNull();
      expect(el.textContent).toContain("The vault changed. The notes below are about Private.");
      button(el, "Check .env files").click();
      await flush();
      expect(el.querySelector('li[data-path=".env"]')!.textContent).toContain("Never backed up");
      expect(el.querySelector('button[aria-label="Back up .env"]')).not.toBeNull();
    } finally {
      app.state.projects = [];
    }
  });

  it("says to approve the request in 1Password while a check waits, and not before", async () => {
    vi.useFakeTimers();
    statusDelay = WAITING_MS * 3;
    const el = onePasswordSection(call as never)!;
    await vi.advanceTimersByTimeAsync(WAITING_MS - 100);
    expect(el.textContent).not.toContain("Approve the request");
    await vi.advanceTimersByTimeAsync(200);
    expect(el.textContent).toContain("Approve the request in 1Password, if it asks.");
    await vi.advanceTimersByTimeAsync(WAITING_MS * 3);
    expect(el.textContent).not.toContain("Approve the request");
    expect(el.textContent).toContain("More than one 1Password account is signed in");
  });

  it("opens the CLI's install page in the browser when the CLI is missing", async () => {
    const open = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (cmd === "op_status") return { state: "cli_missing", choice: null, accounts: [], chosen_account_missing: false };
      return args;
    });
    const el = onePasswordSection(open as never)!;
    await flush();
    expect(el.textContent).toContain("Install the 1Password CLI, then check again.");
    button(el, "How to install it").click();
    expect(open).toHaveBeenLastCalledWith("open_url", { url: "https://developer.1password.com/docs/cli/get-started/" });
  });

  it("says why the vaults couldn't be listed and saves nothing", async () => {
    vaultsFail = true;
    saved = null;
    const el = onePasswordSection(call as never)!;
    await flush();
    el.querySelector<HTMLSelectElement>('select[name="op_account"]')!.value = "AAA";
    button(el, "Use this account").click();
    await flush();
    expect(el.textContent).toContain("1Password didn't list the vaults.");
    expect(el.textContent).not.toContain("in time");
    expect(button(el, "Use this vault").disabled).toBe(true);
    expect(calls.some(([c]) => c === "op_choose")).toBe(false);

    vaultsFail = false;
    button(el, "Try again").click();
    await flush();
    expect(calls.filter(([c]) => c === "op_vaults")).toHaveLength(2);
    expect(button(el, "Use this vault").disabled).toBe(false);
  });

  it("moves a saved choice to the other signed-in account", async () => {
    saved = { account: "AAA", vault: { id: "v1", name: "Private" } };
    const el = onePasswordSection(call as never)!;
    await flush();
    button(el, "Change").click();
    await flush();
    el.querySelector<HTMLSelectElement>('select[name="op_account"]')!.value = "BBB";
    button(el, "Use this account").click();
    await flush();
    el.querySelector<HTMLSelectElement>('select[name="op_vault"]')!.value = "v2";
    button(el, "Use this vault").click();
    await flush();
    expect(saved).toEqual({ account: "BBB", vault: { id: "v2", name: "Backups" } });
  });

  it("lists the vaults once for a first save with one account", async () => {
    oneAccount = true;
    const el = onePasswordSection(call as never)!;
    await flush();
    button(el, "Use this vault").click();
    await flush();
    expect(saved?.vault.id).toBe("v1");
    expect(el.querySelector(".op-ready")).not.toBeNull();
    expect(calls.filter(([c]) => c === "op_vaults")).toHaveLength(1);
  });

  it("Change preselects the saved account", async () => {
    saved = { account: "BBB", vault: { id: "v1", name: "Private" } };
    const el = onePasswordSection(call as never)!;
    await flush();
    button(el, "Change").click();
    await flush();
    expect(el.querySelector<HTMLSelectElement>('select[name="op_account"]')!.value).toBe("BBB");
    el.querySelector<HTMLSelectElement>('select[name="op_account"]')!.value = "AAA";
    button(el, "Back").click();
    await flush();
    button(el, "Change").click();
    await flush();
    expect(el.querySelector<HTMLSelectElement>('select[name="op_account"]')!.value).toBe("BBB");
  });

  it("drops an older check's answer that arrives after a newer one", async () => {
    saved = { account: "AAA", vault: { id: "v1", name: "Private" } };
    const el = onePasswordSection(call as never)!;
    await flush();
    button(el, "Change").click();
    await flush();
    button(el, "Use this account").click();
    await flush();
    el.querySelector<HTMLSelectElement>('select[name="op_vault"]')!.value = "v2";
    // From here each status check waits until it's let go, so two can be running at once.
    const held: { snapshot: Saved; go: () => void }[] = [];
    call.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "op_status") {
        const snapshot: Saved = saved;
        await new Promise<void>((go) => held.push({ snapshot, go }));
        return { state: "ready", account: [a, b].find((x) => x.user_uuid === snapshot!.account), choice: snapshot, accounts: [a, b], chosen_account_missing: false };
      }
      const before = saved;
      saved = (args!.choice as typeof saved) ?? null;
      return before;
    });
    button(el, "Use this vault").click();
    await flush();
    button(el, "Undo").click();
    await flush();
    expect(held.map((x) => x.snapshot?.vault.name)).toEqual(["Backups", "Private"]);
    held[1].go();
    await flush();
    held[0].go();
    await flush();
    expect(el.querySelector(".op-ready")!.textContent).toContain("Private");
  });
});
