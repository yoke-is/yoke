// Settings > 1Password: set up where Yoke backs up a project's .env files. It walks the setup
// chain (see onePasswordLogic.ts) and saves one account and vault for this Mac. The host's own
// accounts and vaults, so a guest's window doesn't show it.
import { settingsHelp } from "./settingsDetails";
import { state } from "./app";
import { accountLabel, CLI_URL, opStep, type OpChoice, type OpStatus, type OpStep, type OpVault } from "./onePasswordLogic";
import type { Call } from "./settings";
import { envBackupsSection, type EnvBackups } from "./envBackups";

/** After this long a check is probably waiting on a Touch ID prompt, so say so. */
export const WAITING_MS = 1500;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string | null)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of kids) if (c) el.append(c);
  return el;
}

function btn(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = h("button", { type: "button", class: cls }, label);
  b.addEventListener("click", onClick);
  return b;
}

function msg(e: unknown): string {
  return e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
}

export function onePasswordSection(call: Call): HTMLElement | null {
  if (state.role === "guest") return null;
  const el = h("section", { class: "onepassword", "aria-label": "1Password" });
  let status: OpStatus | null = null;
  let checking = false;
  /** Calls running longer than WAITING_MS, perhaps on a Touch ID prompt. */
  let slowCalls = 0;
  /** Bumped by each check, so an older answer arriving late is dropped. */
  let checks = 0;
  let picked: string | null = null;
  let changing = false;
  /** The vaults listed for an account: loading, the list, or a failure kept until Try again. */
  let vaults: { account: string; list: OpVault[] | "loading" | "failed" } | null = null;
  let note = "";
  /** The choice the last save replaced, offered back as Undo. */
  let undo: { before: OpChoice | null } | null = null;
  const accountSelect = h("select", { name: "op_account", "aria-label": "1Password account" });
  const vaultSelect = h("select", { name: "op_vault", "aria-label": "Vault" });
  /** Kept across redraws, so a project's rows and history survive them. */
  let envs: EnvBackups | null = null;
  /** The account and vault `envs` was read from. */
  let envsFor: { key: string; name: string } | null = null;

  /** `p`, saying to approve the request in 1Password while it takes longer than WAITING_MS. */
  async function watched<T>(p: Promise<T>): Promise<T> {
    let slow = false;
    const timer = setTimeout(() => {
      slow = true;
      slowCalls++;
      draw();
    }, WAITING_MS);
    try {
      return await p;
    } finally {
      clearTimeout(timer);
      if (slow) slowCalls--;
    }
  }

  async function check() {
    const mine = ++checks;
    checking = true;
    draw();
    let got: OpStatus;
    try {
      got = await watched(call<OpStatus>("op_status"));
    } catch (e) {
      got = { state: "no_answer", message: msg(e), choice: null, accounts: [], chosen_account_missing: false };
    }
    if (mine !== checks) return;
    status = got;
    checking = false;
    draw();
  }

  async function loadVaults(account: string) {
    if (vaults?.account === account) return;
    const mine = { account, list: "loading" as const };
    vaults = mine;
    let list: OpVault[] | "failed";
    try {
      list = await watched(call<OpVault[]>("op_vaults", { account }));
    } catch {
      list = "failed";
    }
    if (vaults !== mine) return;
    vaults = { account, list };
    draw();
  }

  /** Leave the vault step: the next visit lists the vaults afresh. */
  function leaveVaults() {
    vaults = null;
    // So the next visit starts from the saved account, not this visit's pick.
    accountSelect.replaceChildren();
    picked = null;
    changing = false;
  }

  async function choose(choice: OpChoice | null, done: string) {
    try {
      const before = await call<OpChoice | null>("op_choose", { choice });
      undo = { before };
      note = done;
      leaveVaults();
      // The old status would draw the vault step again (and list the vaults again) until the
      // new one arrives.
      status = null;
    } catch (e) {
      note = msg(e);
    }
    await check();
  }

  async function putBack() {
    const was = undo;
    if (!was) return;
    try {
      await call("op_choose", { choice: was.before });
      note = was.before ? `Backups go to ${was.before.vault.name} again.` : "No vault is chosen now.";
      undo = null;
      leaveVaults();
      status = null;
    } catch (e) {
      note = msg(e);
    }
    await check();
  }

  function stepView(step: OpStep): (Node | null)[] {
    const again = btn(checking ? "Checking…" : "Check again", () => void check());
    again.disabled = checking;
    switch (step.kind) {
      case "install":
        return [
          h("p", {}, "Install the 1Password CLI, then check again."),
          h("div", { class: "row" }, btn("How to install it", () => void call("open_url", { url: CLI_URL }).catch((e) => {
            note = `Couldn't open the page: ${msg(e)}`;
            draw();
          })), again),
        ];
      case "integration":
        return [h("p", {}, "In the 1Password app, open Settings > Developer and turn on Integrate with 1Password CLI. Then check again."), h("div", { class: "row" }, again)];
      case "retry":
        return [h("p", {}, step.text), h("div", { class: "row" }, again)];
      case "account": {
        const keep = accountSelect.value;
        accountSelect.replaceChildren(...step.accounts.map((a) => h("option", { value: a.user_uuid }, accountLabel(a))));
        const saved = status?.choice?.account;
        if (step.accounts.some((a) => a.user_uuid === keep)) accountSelect.value = keep;
        else if (saved && step.accounts.some((a) => a.user_uuid === saved)) accountSelect.value = saved;
        return [
          h("p", {}, "More than one 1Password account is signed in. Which one should keep the backups?"),
          h(
            "div",
            { class: "row" },
            accountSelect,
            btn("Use this account", () => {
              picked = accountSelect.value;
              draw();
            }),
            changing ? btn("Back", () => {
              leaveVaults();
              draw();
            }) : null,
          ),
        ];
      }
      case "vault": {
        void loadVaults(step.account.user_uuid);
        const list = vaults?.account === step.account.user_uuid ? vaults.list : "loading";
        const keep = vaultSelect.value;
        vaultSelect.replaceChildren(...(Array.isArray(list) ? list : []).map((v) => h("option", { value: v.id }, v.name)));
        if (Array.isArray(list) && list.some((v) => v.id === keep)) vaultSelect.value = keep;
        const use = btn("Use this vault", () => {
          const v = Array.isArray(list) ? list.find((x) => x.id === vaultSelect.value) : undefined;
          if (v) void choose({ account: step.account.user_uuid, vault: v }, `Backups will go to ${v.name}.`);
        });
        use.disabled = !Array.isArray(list) || list.length === 0;
        const back = step.accounts.length > 1 || changing ? btn("Back", () => {
          leaveVaults();
          draw();
        }) : null;
        const again = btn("Try again", () => {
          vaults = null;
          draw();
        });
        return [
          h("p", {}, `Which vault in ${accountLabel(step.account)} should keep the backups?`),
          list === "loading" ? h("p", { class: "help" }, "Listing the vaults…") : null,
          list === "failed" ? h("p", { class: "notice" }, "1Password didn't list the vaults.") : null,
          Array.isArray(list) && list.length === 0 ? h("p", { class: "notice" }, "This account has no vaults Yoke can see.") : null,
          h("div", { class: "row" }, vaultSelect, use, list === "failed" ? again : null, back),
        ];
      }
      case "ready": {
        // Rows read from another vault would claim backups this one doesn't hold. Every way the
        // choice changes (a save, Undo, another Mac's save seen on a check) ends in this step, and
        // envsFor makes a redraw of the same choice a no-op.
        const key = `${step.choice.account}/${step.choice.vault.id}`;
        if (envs && envsFor && envsFor.key !== key) envs.vaultChanged(envsFor.name);
        envsFor = { key, name: step.choice.vault.name };
        const change = btn("Change", () => {
          changing = true;
          draw();
        });
        change.setAttribute("aria-describedby", "backup-vault-help");
        return [
          h("p", { class: "op-ready", id: "backup-vault-help" }, "Backups go to the vault ", h("b", {}, step.choice.vault.name), ` in ${accountLabel(step.account)}.`),
          h("div", { class: "row" }, change),
          (envs ??= envBackupsSection(call)),
        ];
      }
    }
  }

  function draw() {
    const step = status ? opStep(status, picked, changing) : null;
    const parts: (Node | null)[] = [
      h("h2", {}, "1Password"),
      h("p", { class: "help" }, "Nothing is sent until Back up."),
      settingsHelp("Choose the 1Password vault for backups of your projects' .env files. Choosing one sends nothing: Yoke writes to 1Password only when you press Back up on a project, and agents never read your vaults. To keep variables off the disk entirely, 1Password Environments can mount a project's .env for you; Yoke doesn't use it."),
      note ? h("p", { class: "notice" }, note, undo ? " " : null, undo ? btn("Undo", () => void putBack()) : null) : null,
      status?.chosen_account_missing ? h("p", { class: "notice" }, "The account you chose before isn't signed in on this Mac now. Choose again, or sign it in and check again.") : null,
      slowCalls > 0 ? h("p", { class: "help", "aria-live": "polite" }, "Approve the request in 1Password, if it asks.") : null,
      ...(step ? stepView(step) : [h("p", { class: "help" }, "Checking 1Password…")]),
    ];
    el.replaceChildren(...parts.filter((n): n is Node => n !== null));
  }

  void check();
  return el;
}
