// Settings > Accounts: the Claude and Codex subscriptions on this Mac, each with its plan usage as
// the CLI last reported it: through kitchen for agents, or an opt-in status line for Claude
// sessions outside kitchen. Yoke keeps folder paths only; the CLIs own every login.
import { plainSentence, plainWords } from "./logic";
import { settingsHelp } from "./settingsDetails";
import { keptEntry } from "./settingsDrafts";
import type { Call } from "./settings";
import { composing } from "./sendKey";
import { agentTypeIcon } from "./components/agentTypeIcon";
import { signinPanel } from "./components/signinPanel";
import { shownAsSaved, signinText, type Signin } from "./addAgent";

export { shownAsSaved };

export interface Window {
  name: string;
  used_percent: number;
  resets_at: number;
}

export interface AccountView {
  id: string;
  provider: "claude" | "codex";
  label: string;
  dir: string;
  expected_email: string | null;
  /** Runs its agents on a one-year token in the Keychain: signed in from Add agent, or a folder
   * account that took one in Settings (`keeps_folder`, whose agents still run in `dir`). */
  keychain?: boolean;
  keeps_folder?: boolean;
  /** When the token stops working (Unix seconds); null when the Keychain's date isn't readable. */
  token_ends?: number | null;
  logged_in: boolean;
  email: string | null;
  warning: string | null;
  meter: { windows: Window[]; plan: string | null; as_of: number; source: "kitchen" | "status line" | "codex log" } | null;
  tap: boolean;
  pending: boolean;
  /** Claude only: use of the monthly spend cap (`used_percent` null when the last ask failed); null or
   * absent with no cap or before Yoke has asked. */
  spend?: { used_percent: number | null; as_of: number } | null;
  /** The label of an earlier account that looks like the same login. */
  duplicate_of?: string | null;
  /** This Mac's own Claude login only: the saved account it is signed in to, shown in its place. */
  same_login_as?: string | null;
  /** A saved Claude account that this Mac's own Claude login is signed in to too. */
  mac_login?: boolean;
  /** False once the person chose to be asked before each project; absent until Yoke first trusts them. */
  trust_projects?: boolean | null;
  /** Claude folder logins: what `claude auth status` says now, the check the limit mover makes.
   * `logged_in` already follows it; null or absent when it wasn't asked. */
  sign_in?: "in" | "out" | "unchecked" | null;
}

/** How many days before a token ends Settings and the banner start to warn. */
export const TOKEN_WARN_DAYS = 14;

/** A token's end date as people read it. */
export function tokenDate(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** Whole days until `ends`, counting a part day as one. */
export function daysLeft(ends: number, nowSec: number): number {
  return Math.max(0, Math.ceil((ends - nowSec) / 86400));
}

/** Whether the account's token has ended or ends within `TOKEN_WARN_DAYS`. */
export function tokenEndsSoon(a: AccountView, nowSec: number): boolean {
  return !!a.keychain && a.token_ends != null && a.token_ends - nowSec <= TOKEN_WARN_DAYS * 86400;
}

/** The token line of a Keychain account's card; `warn` once it ends within `TOKEN_WARN_DAYS`. */
export function tokenLine(a: AccountView, nowSec: number): { text: string; warn: boolean } | null {
  if (!a.keychain) return null;
  const end = a.token_ends;
  if (end == null) return { text: "Runs on a one-year token. Yoke can't read when it ends from the Keychain.", warn: false };
  if (end <= nowSec) return { text: `Its one-year token ended on ${tokenDate(end)}. Renew it to start agents on this account again.`, warn: true };
  if (tokenEndsSoon(a, nowSec)) {
    const d = daysLeft(end, nowSec);
    return { text: `Its one-year token ends in ${d === 1 ? "1 day" : `${d} days`}, on ${tokenDate(end)}. Renew it before then.`, warn: true };
  }
  return { text: `Runs on a one-year token until ${tokenDate(end)}. Yoke can't ask Claude whether a token still works, so it counts as signed in until then.`, warn: false };
}

/** Whether the card offers a one-year token: a Claude account saved in its own folder, or one
 * already on a token, to renew it. */
export function offersToken(a: AccountView): boolean {
  return a.provider === "claude" && a.dir !== "" && !a.pending;
}

/** Whether a Claude session the person starts could use this account's folder, so the opt-in
 * status line there would see it: not an Add agent token, whose folder only held its sign-in. */
function tapUseful(a: AccountView): boolean {
  return a.provider === "claude" && a.logged_in && !a.tap && (!a.keychain || !!a.keeps_folder);
}

/** What deleting a token here does and doesn't do: Anthropic's own record of it stays. */
export const TOKEN_NOT_CANCELLED = "Deleting the token from this Mac's Keychain doesn't cancel it at Anthropic: it keeps working until its end date for anyone who has a copy.";

/** Whether the card offers Stop using token: a folder login that took one has that login to go
 * back to. A token from Add agent has none; Remove takes it away. */
export function offersStopToken(a: AccountView): boolean {
  return !!a.keychain && !!a.keeps_folder;
}

/** What the card says once Stop using token went through. */
export function stoppedTokenText(a: AccountView): string {
  return `${a.label} is back on its folder login. Agents already running switch at their next restart. ${TOKEN_NOT_CANCELLED}`;
}

/** What the token sign-in in an account's card says, where it differs from Add agent's. */
export function tokenSigninText(a: AccountView, s: Signin): string {
  switch (s.state) {
    case "open":
      return `Sign in as ${a.email ?? a.expected_email ?? `the account ${a.label} uses`}. Claude then makes a token that lasts a year, which Yoke keeps in your Keychain and nowhere else. Agents on a token can't use Remote Control or claude.ai connectors. To use another browser or profile, copy the link and paste it there.`;
    case "saved": {
      const as = s.signed_in_as;
      const who = as ? ` The token is for ${as}.` : " Yoke couldn't read which Claude account that sign-in was; check the email on this card.";
      return `${a.label} now runs its agents on a one-year token.${who} Agents already running switch at their next restart.`;
    }
    default:
      return signinText(s);
  }
}

/** A status-line reading older than this may no longer match the account. */
export const STALE_SEC = 3600;

let accountReadSequence = 0;

/** Order the banner and Settings reads by when they start, even if they finish out of order. */
export function beginAccountsRead(): number {
  return ++accountReadSequence;
}

/** Whether this account's card offers project trust: only a Claude login in its own folder keeps its
 * own folder trust; this Mac's login and Keychain accounts share Claude's usual config. Signed out,
 * trust already given can still be taken back. */
export function showsTrust(a: AccountView): boolean {
  return a.provider === "claude" && a.dir !== "" && !a.keychain && (a.logged_in || a.trust_projects === true);
}

/** The buttons that say whether an account's agents ask before their first work in a project. */
export const ASK_FIRST = "Ask before working in each project";
export const DONT_ASK = "Work in projects without asking";

/** Whether agents on this account ask first, on its card: they don't unless the person chose it, and
 * that is said only once Yoke has saved it. Asking first covers every project Yoke allowed before,
 * not only new ones. */
function trustRow(a: AccountView, act: (cmd: string, args: Record<string, unknown>, done: string) => void): HTMLElement | null {
  if (!showsTrust(a)) return null;
  const stop = "stop and wait for you once in each project";
  if (a.trust_projects == null) return h("p", { class: "muted" }, `Agents on this account may ${stop}. Yoke hasn't saved your projects to it yet.`);
  const [button, line, done] = a.trust_projects
    ? [ASK_FIRST, `Agents on this account start work in your projects without asking. Press this and they'll ${stop} where you haven't answered Claude yet.`, `Agents on ${a.label} will ${stop} where you haven't answered Claude yet.`]
    : [DONT_ASK, `Agents on this account ${stop}. Press this and they'll start work without asking.`, `Agents on ${a.label} can now work in your projects without asking.`];
  return h("div", { class: "trust" }, btn(button, () => act("account_trust", { id: a.id, allow: !a.trust_projects }, done)), h("p", { class: "muted" }, line));
}

export const MONTHLY_SPEND = "monthly spend";

/** The monthly spend cap as a window that never resets on its own clock: Claude doesn't say when
 * the month turns over, so it has no reset time. Null when there's no cap or its use is unknown. */
export function spendWindow(a: AccountView): Window | null {
  const p = a.spend?.used_percent;
  return p == null ? null : { name: MONTHLY_SPEND, used_percent: p, resets_at: Number.POSITIVE_INFINITY };
}

/** "2h 5m", "3d 4h", "12m": a duration in seconds, two units at most. */
export function span(sec: number): string {
  const m = Math.max(0, Math.round(sec / 60));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
  return `${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ""}`;
}

/** Round down so a reading below a limit never appears to have reached it. */
export function usagePercent(usedPercent: number): number {
  return Number.isFinite(usedPercent) ? Math.min(100, Math.max(0, Math.floor(usedPercent))) : 0;
}

/** A window's caption; once its reset time passes the reading no longer holds. */
export function windowLine(w: Window, nowSec: number): string {
  if (w.resets_at <= nowSec) return `${w.name}: reset since the last report`;
  return `${w.name}: ${usagePercent(w.used_percent)}% used, resets in ${span(w.resets_at - nowSec)}`;
}

/** The monthly spend line under an account's meters; null when there's no cap to show. */
export function spendLine(a: AccountView): string | null {
  if (!a.spend) return null;
  const w = spendWindow(a);
  return `Monthly spend: ${w ? `${usagePercent(w.used_percent)}% used` : "unknown"}`;
}

/** The caption under an empty meter, for an account with no reading yet. */
export function meterHint(a: AccountView): string {
  if (!a.logged_in && a.pending) return "Waiting for the sign-in in Terminal…";
  if (a.sign_in === "out") return "Signed out";
  if (a.sign_in === "unchecked") return "Couldn't check sign-in";
  if (!a.logged_in) return "Not signed in";
  return "No data yet";
}

/** Whether the account's meter can be shown: not once its sign-in is gone or can't be checked. */
export function showsMeter(a: AccountView): boolean {
  return a.meter !== null && a.sign_in !== "out" && a.sign_in !== "unchecked";
}

/** A status-line reading old enough that it may no longer hold; agents' readings are always now. */
export function meterStale(m: NonNullable<AccountView["meter"]>, nowSec: number): boolean {
  return m.source !== "kitchen" && nowSec - m.as_of > STALE_SEC;
}

/** Where a meter's reading came from, and how old it is. */
export function meterSource(m: NonNullable<AccountView["meter"]>, nowSec: number): string {
  if (m.source === "kitchen") return `Reported by your swarm agents${m.plan ? ` · plan ${m.plan}` : ""}`;
  if (meterStale(m, nowSec)) return `Stale: last reported ${span(nowSec - m.as_of)} ago${m.plan ? ` · plan ${m.plan}` : ""}`;
  return `As of ${span(nowSec - m.as_of)} ago${m.plan ? ` · plan ${m.plan}` : ""}`;
}

/** The settings file the opt-in status line goes in: the account's folder, else Claude's own. */
function settingsPath(a: AccountView): string {
  return `${a.dir || "~/.claude"}/settings.json`;
}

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

/** The account being renamed, if any, and what to do with its name field. Ending a rename swaps the
 * field back to the name in place: a redraw would replace the button whose click ended it. */
interface Rename {
  id: string | null;
  start: (a: AccountView) => void;
  /** The new name, already trimmed and different from the old one. Ends the rename once settled. */
  save: (a: AccountView, label: string) => void;
  /** The field is gone: catch up on any redraw put off while it was open. */
  end: () => void;
}

function nameField(a: AccountView, r: Rename): HTMLElement {
  if (r.id !== a.id) return h("b", {}, a.label);
  const input = h("input", { class: "rename", "aria-label": "Account name", autocomplete: "off" });
  input.value = a.label;
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    r.id = null;
    const name = input.value.trim();
    const changed = save && name !== "" && name !== a.label;
    const head = input.parentElement;
    input.replaceWith(h("b", {}, changed ? name : a.label));
    // From the keyboard, focus goes back to the card's own Rename button rather than the page.
    if (keyboard) [...(head?.closest(".account")?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Rename")?.focus();
    if (changed) r.save(a, name);
    else r.end();
  };
  let keyboard = false;
  input.addEventListener("keydown", (e) => {
    if (composing(e) || (e.key !== "Enter" && e.key !== "Escape")) return;
    // Escape ends the rename, not Settings.
    e.stopPropagation();
    e.preventDefault();
    keyboard = true;
    finish(e.key === "Enter");
  });
  input.addEventListener("blur", () => finish(true));
  return input;
}

/** An account card's token sign-in, kept across redraws so a refresh doesn't end it. */
interface TokenPanels {
  get: (a: AccountView) => HTMLElement | null;
  start: (a: AccountView) => void;
}

/** The line on a saved account's card that this Mac's own login, `mac`, is folded into. */
export function macLoginLine(mac: AccountView): string {
  return mac.label === "This Mac's Claude login" ? "This Mac's own Claude login is signed in to this account too." : `This Mac's own Claude login (${mac.label}) is signed in to this account too.`;
}

/** `mac` is this Mac's own login when it is shown as `a`'s card, else null. */
function card(a: AccountView, act: (cmd: string, args: Record<string, unknown>, done: string) => void, nowSec: number, r: Rename, tokens: TokenPanels, mac: AccountView | null = null): HTMLElement {
  const who = a.email ?? (a.provider === "codex" && a.logged_in ? "Signed in with ChatGPT" : null);
  const meters = a.meter && showsMeter(a)
    ? h(
        "div",
        { class: meterStale(a.meter, nowSec) ? "meters stale" : "meters" },
        ...a.meter.windows.map((w) => {
          const pct = w.resets_at <= nowSec ? 0 : usagePercent(w.used_percent);
          return h("div", { class: "meter" }, h("div", { class: "bar", role: "meter", "aria-valuenow": String(pct), "aria-label": `${a.label} ${w.name}` }, h("span", { style: `width:${pct}%` })), windowLine(w, nowSec));
        }),
        h("p", { class: "muted" }, meterSource(a.meter, nowSec)),
      )
    : h(
        "div",
        { class: "meters" },
        h("div", { class: a.sign_in === "out" && !a.pending ? "meter signed-out" : "meter" }, h("div", { class: "bar empty", role: "meter", "aria-valuenow": "0", "aria-valuetext": meterHint(a), "aria-label": `${a.label} usage` }, h("span")), meterHint(a)),
      );
  const spend = spendLine(a);
  const token = tokenLine(a, nowSec);
  // Sessions started with plain `claude` use this Mac's own login, so a card that stands for it
  // offers that login's status line, not one in its own folder.
  const tap = mac ?? a;
  const tapLine = mac
    ? `Swarm agents report this account's usage on their own. To also count the sessions you start yourself with plain claude on this Mac, Yoke can add a status line to this Mac's own login, ${settingsPath(mac)}.`
    : `Swarm agents report this account's usage on their own. To also count Claude sessions you start yourself, Yoke can add a status line to ${settingsPath(a)}.`;
  return h(
    "li",
    { class: "account", "data-id": a.id },
    h("div", { class: "account-head" }, agentTypeIcon(a.provider), nameField(a, r), h("span", { class: "tag" }, a.provider === "claude" ? "Claude" : "Codex"), who ? h("span", { class: "muted" }, who) : null),
    a.warning ? h("p", { class: "warn" }, a.warning) : null,
    a.duplicate_of ? h("p", { class: "warn" }, `Looks like a duplicate of ${a.duplicate_of}.`) : null,
    mac ? h("p", { class: "muted mac-login" }, macLoginLine(mac)) : null,
    meters,
    spend ? h("p", { class: "muted spend" }, spend) : null,
    token ? h("p", { class: token.warn ? "warn token-line" : "muted token-line" }, token.text) : null,
    a.keychain ? h("p", { class: "muted token-cancel" }, TOKEN_NOT_CANCELLED) : null,
    trustRow(a, act),
    tapUseful(tap) ? h("p", { class: "muted tap-offer" }, tapLine) : null,
    tokens.get(a),
    h(
      "div",
      { class: "row" },
      a.sign_in === "out" && !a.pending && !a.keychain ? btn("Sign in again", () => act("account_sign_in_again", { id: a.id }, `Sign in to ${a.label} in the Terminal window that opened, then come back here.`), "sign-in-again") : null,
      offersToken(a) ? btn(a.keychain ? "Renew token" : "Use a one-year token", () => tokens.start(a), "use-token") : null,
      offersStopToken(a) ? btn("Stop using token", () => act("account_stop_token", { id: a.id }, stoppedTokenText(a)), "stop-token danger") : null,
      tapUseful(tap) ? btn("Meter sessions outside swarms", () => act("account_meter_on", { id: tap.id }, `Added a status line to ${settingsPath(tap)}.`)) : null,
      a.duplicate_of ? btn("Keep both", () => act("account_keep_duplicate", { id: a.id }, `Kept ${a.label}.`)) : null,
      a.warning && a.email ? btn(`Use ${a.email}`, () => act("account_accept", { id: a.id }, `${a.label} now expects ${a.email}.`)) : null,
      btn("Rename", () => r.start(a)),
      a.dir ? btn("Remove", () => act("account_remove", { id: a.id }, a.keychain ? `Removed ${a.label} and deleted its token from the Keychain. Agents already on it stop at their next restart. ${TOKEN_NOT_CANCELLED}` : `Removed ${a.label}. Its login stays in ${a.dir}.${a.pending ? " Close its Terminal sign-in window first." : ""}`), "danger") : null,
    ),
  );
}

/** The Accounts section; refreshes every 30 s while on screen. `agents` draws what goes under the
 * cards, from the accounts just read. */
/** The list under the cards: `list` draws it, and `read`, after each read of the accounts, fetches
 *  what it needs besides them and calls `changed` when some arrives. */
export interface AgentsPart {
  list: (accounts: AccountView[], nowSec: number) => HTMLElement | null;
  read?: (changed: () => void) => void;
}

export function accountsSection(call: Call, now = () => Date.now(), onRead?: (accounts: AccountView[], sequence: number) => void, agents?: AgentsPart): HTMLElement {
  const el = h("section", { class: "accounts" });
  const name = h("input", { placeholder: "Name, e.g. Work Max", "aria-label": "Account name", autocomplete: "off" });
  const nameKept = keptEntry("account-name", name);
  const provider = h("select", { "aria-label": "Provider" }, h("option", { value: "claude" }, "Claude"), h("option", { value: "codex" }, "Codex"));
  let list: AccountView[] = [];
  let status = "";
  let readNumber = 0;
  let unpublished: number | null = null;
  // A redraw while a name is being typed would drop it, and one between a press and its release
  // would replace the button being clicked; either way it waits.
  let stale = false;
  let held = false;
  el.addEventListener("pointerdown", () => (held = true), true);
  const redraw = () => {
    if (rename.id || held) {
      stale = true;
      return;
    }
    draw();
    // A read can redraw the window, so publish only after the cards' interaction hold ends.
    if (unpublished !== null) {
      const sequence = unpublished;
      unpublished = null;
      onRead?.(list, sequence);
    }
  };
  const released = () => {
    held = false;
    // After this press's click.
    if (stale) setTimeout(() => { stale = false; redraw(); }, 0);
  };
  // A press the browser cancels (a scroll gesture, a lost pointer) ends without a pointerup.
  const ends = ["pointerup", "pointercancel"];
  for (const t of ends) window.addEventListener(t, released, true);
  const rename: Rename = {
    id: null,
    start: (a) => {
      rename.id = a.id;
      draw();
      const input = el.querySelector<HTMLInputElement>("input.rename");
      input?.focus();
      input?.select();
    },
    save: async (a, label) => {
      try {
        await call("account_rename", { id: a.id, label });
        // A refresh during the edit or the call may have replaced `list`, and `a` with it.
        for (const x of [a, list.find((x) => x.id === a.id)]) if (x) x.label = label;
        // A refresh sent before the rename may still land with the old name; this one can't.
        void load();
      } catch (e) {
        status = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't rename that account." });
        stale = true;
      }
      rename.end();
    },
    end: () => {
      if (stale && !held) setTimeout(() => { stale = false; redraw(); }, 0);
    },
  };

  const load = async () => {
    const read = beginAccountsRead();
    readNumber = read;
    try {
      const accounts = await call<AccountView[]>("accounts_list");
      if (read !== readNumber) return;
      list = accounts;
      unpublished = read;
    } catch (e) {
      if (read !== readNumber) return;
      status = `Can't read accounts: ${plainWords(call, e, { from: "Yoke", failed: "something went wrong." })}`;
    }
    redraw();
    agents?.read?.(() => el.isConnected && redraw());
    watchSignIn();
  };
  // A sign-in in Terminal shows here within a second of finishing, not at the next 30 s refresh.
  let watch: ReturnType<typeof setTimeout> | undefined;
  const watchSignIn = () => {
    clearTimeout(watch);
    if (!list.some((a) => a.pending)) return;
    watch = setTimeout(async () => {
      if (!el.isConnected) return;
      const done = await call<boolean>("account_pending_done").catch(() => false);
      if (done) void load();
      else watchSignIn();
    }, 1000);
  };
  const act = async (cmd: string, args: Record<string, unknown>, done: string) => {
    try {
      await call(cmd, args);
      status = done;
    } catch (e) {
      status = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't change that account." });
    }
    await load();
  };
  // The backend runs one sign-in at a time, so at most one card holds a token sign-in.
  let tokenFor: { id: string; el: HTMLElement; cancel: () => void } | null = null;
  const tokens: TokenPanels = {
    get: (a) => (tokenFor?.id === a.id ? tokenFor.el : null),
    start: (a) => {
      tokenFor?.cancel();
      const p = signinPanel({
        call: call as <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
        backend: "claude",
        account: a.id,
        text: (s) => tokenSigninText(a, s),
        onSaved: () => void load(),
      });
      tokenFor = { id: a.id, el: p.el, cancel: p.cancel };
      draw();
      p.begin();
    },
  };
  const add = h("form", { class: "row" }, provider, name, h("button", { type: "submit" }, "Add account"));
  add.addEventListener("submit", (ev) => {
    ev.preventDefault();
    act("account_add", { provider: provider.value, label: name.value }, "Sign in in the Terminal window that opened, then come back here.").then(() => {
      if (status.startsWith("Sign in")) nameKept.sent();
    });
  });

  function draw() {
    // Rebuilding the cards would drop focus from a card's button; put it back on the same one.
    const focused = document.activeElement;
    const keep = el.contains(focused) && focused instanceof HTMLButtonElement ? { id: focused.closest<HTMLElement>(".account")?.dataset.id, text: focused.textContent } : null;
    const nowSec = Math.floor(now() / 1000);
    const kids: (HTMLElement | null)[] = [
      h("h2", {}, "Accounts"),
      h("p", { class: "help" }, "Each account signs in separately."),
      settingsHelp(`Your Claude and Codex subscriptions and how much of each is used. Each account signs in with its own CLI in its own folder; Yoke never reads a login. One sign-in at a time. Where a Claude account's card offers ${ASK_FIRST}, its agents start work in your projects without asking, so each project's own Claude settings, hooks and MCP servers can run. Press it to be asked first.`),
      status ? h("p", { class: "notice" }, status) : null,
      // This Mac's own login on a saved account is that account's card, not a second one.
      h("ul", { class: "account-list" }, ...list.filter((a) => !shownAsSaved(a, list)).map((a) => card(a, act, nowSec, rename, tokens, (a.mac_login && list.find((x) => shownAsSaved(x, list))) || null))),
      add,
      list.length ? agents?.list(list, nowSec) ?? null : null,
    ];
    el.replaceChildren(...kids.filter((k): k is HTMLElement => k !== null));
    if (keep?.id) [...(el.querySelector(`.account[data-id="${CSS.escape(keep.id)}"]`)?.querySelectorAll("button") ?? [])].find((b) => b.textContent === keep.text)?.focus();
  }

  draw();
  load();
  const timer = setInterval(() => {
    if (el.isConnected) return load();
    clearInterval(timer);
    for (const t of ends) window.removeEventListener(t, released, true);
  }, 30_000);
  return el;
}
