// The top-of-window warning when a Claude or Codex account nears a plan limit: which account,
// which window, and what happens next in plain words. Readings come from Settings → Accounts'
// meters, so this says nothing an account's meter doesn't show.
import { span, spendWindow, type AccountView, type Window } from "./accounts";

export type LimitLevel = "info" | "warn" | "danger";

export interface LimitBanner {
  level: LimitLevel;
  text: string;
}

/** Use at which the banner turns blue, yellow and red. */
export const LIMIT_LEVELS: [number, LimitLevel][] = [
  [95, "danger"],
  [90, "warn"],
  [80, "info"],
];

const WINDOW_NAMES: Record<string, string> = { "5h": "5-hour", "7d": "weekly" };
const PROVIDER: Record<AccountView["provider"], string> = { claude: "Claude", codex: "Codex" };

/** An account's most-used window that hasn't reset since it was read, its monthly spend included. */
export function worstWindow(a: AccountView, nowSec: number): Window | null {
  let worst: Window | null = null;
  const spend = spendWindow(a);
  for (const w of [...(a.meter?.windows ?? []), ...(spend ? [spend] : [])]) if (w.resets_at > nowSec && (!worst || w.used_percent > worst.used_percent)) worst = w;
  return worst;
}

function levelOf(pct: number): LimitLevel | null {
  return LIMIT_LEVELS.find(([at]) => pct >= at)?.[1] ?? null;
}

/** The banner for the account closest to a limit, or null when every account is under 80%. */
export function limitBanner(accounts: AccountView[], nowSec: number): LimitBanner | null {
  let top: { a: AccountView; w: Window } | null = null;
  for (const a of accounts) {
    if (!a.logged_in) continue;
    const w = worstWindow(a, nowSec);
    if (w && (!top || w.used_percent > top.w.used_percent)) top = { a, w };
  }
  const level = top && levelOf(top.w.used_percent);
  if (!top || !level) return null;
  const { a, w } = top;
  const kind = PROVIDER[a.provider];
  const pct = Math.min(100, Math.round(w.used_percent));
  const head = `${kind} account “${a.label}” is at ${pct}% of its ${WINDOW_NAMES[w.name] ?? w.name} limit.`;
  // Kitchen un-pauses an agent only when someone releases or prompts it, not when the limit resets.
  // A spend cap's month has no reset time Yoke can read, so it gets no countdown.
  const resets = Number.isFinite(w.resets_at) ? ` ${RESETS}${span(w.resets_at - nowSec)}.` : "";
  const next =
    level === "info"
      ? `Agents keep working; at 100% they pause until someone resumes them.${resets}`
      : `Agents on it pause at 100% and stay paused until someone resumes them.${resets}`;
  const other = otherAccount(accounts, a, nowSec, level === "info" ? "hint" : "stop");
  return { level, text: `${head} ${next} ${other}` };
}

const RESETS = "The limit resets in ";

/** What a screen reader is told: the banner without its countdown, which changes every minute and
 * isn't news on its own. */
export function announcement(b: LimitBanner | null): string {
  return b ? b.text.replace(new RegExp(` ?${RESETS}[^.]*\\.`), "") : "";
}

/** Where agents could go instead of `a`: a same-kind signed-in account with room, one whose
 * usage isn't known yet, or none, said as a soft hint (`hint`) or as Yoke stopping (`stop`).
 * Accounts in `full` have cooks paused on a limit, so they have no room whatever they read. */
function otherAccount(accounts: AccountView[], a: AccountView, nowSec: number, none: "hint" | "stop", full: Set<string> = new Set()): string {
  const kind = PROVIDER[a.provider];
  // One with no reading yet is unknown, not empty.
  const others = accounts.filter((o) => o.id !== a.id && o.provider === a.provider && o.logged_in && !full.has(o.id));
  const roomy = others.find((o) => o.meter && (worstWindow(o, nowSec)?.used_percent ?? 0) < 80);
  const unread = others.find((o) => !o.meter);
  if (roomy) return `“${roomy.label}” is also signed in and has room.`;
  if (unread) return `“${unread.label}” is also signed in; its usage isn't known yet.`;
  if (none === "hint") {
    return others.length
      ? `Other signed-in ${kind} accounts are at 80% or more too.`
      : `There's no other ${kind} account signed in: add one in Settings → Accounts.`;
  }
  return `There's no other ${kind} account with room, so Yoke will stop working soon. Add one in Settings → Accounts.`;
}

/** A cook kitchen reports as paused: its pause reason and the account it runs on. */
export interface PausedCook {
  paused: string;
  backend?: string | null;
  /** Yoke's saved account id; absent for the kitchen's usual login. */
  account?: string | null;
  /** The kitchen's host when it isn't this Mac; its usual login is that host's, not this Mac's. */
  host?: string | null;
}

/** Kitchen's pause text starts with the CLI's error type ("rate_limit: You've hit…"), or is that
 * reason as JSON. A plan or spend limit is `rate_limit` or `billing_error`; other errors ("exceed
 * context limit") aren't limits whatever they say. A Codex pause is the agent's last message, then
 * "Codex error:" and the error; only the error part can say it hit a usage limit. */
const LIMIT_TYPE = /^(rate_limit|billing_error)\b|"(rate_limit|billing_error)"/;
const codexError = (text: string) => { const i = text.lastIndexOf("Codex error:"); return i < 0 ? "" : text.slice(i); };
const isLimit = (c: PausedCook) => LIMIT_TYPE.test(c.paused) || (c.backend === "codex" && /\busage limit\b/i.test(codexError(c.paused)));
const NAMES: Record<string, AccountView["provider"]> = { claude: "claude", codex: "codex" };
/** Kitchen's default backend is Claude, so a cook that doesn't say is on Claude. */
const providerOf = (c: PausedCook): AccountView["provider"] | null => NAMES[c.backend ?? "claude"] ?? null;
const remoteOf = (c: PausedCook) => (c.host && c.host !== "local" ? c.host : null);
/** The account a cook's limit counts against: a saved one, or its kitchen host's usual login. */
const keyOf = (c: PausedCook) => c.account ?? `${remoteOf(c) ? `${remoteOf(c)}:` : ""}${providerOf(c) ?? c.backend}-default`;
function loginName(c: PausedCook): string {
  const p = providerOf(c);
  const kind = p ? PROVIDER[p] : c.backend!;
  const host = remoteOf(c);
  return host ? `The ${kind} login on ${host}` : `This Mac's ${kind} login`;
}

/** The red banner when kitchen has paused cooks on a limit; it outranks the usage banner, since
 * a spend limit shows nowhere else. Null when no cook is paused on one. */
export function pauseBanner(accounts: AccountView[], cooks: PausedCook[], nowSec: number): LimitBanner | null {
  const hit = cooks.filter(isLimit);
  if (!hit.length) return null;
  const c = hit[0];
  const id = keyOf(c);
  // Accounts lists this Mac's logins; a remote kitchen's usual login is none of them.
  const a = c.account || !remoteOf(c) ? accounts.find((x) => x.id === id) : undefined;
  const label = a?.label ?? (c.account ? "an account" : loginName(c));
  const same = hit.filter((x) => keyOf(x) === id).length;
  const waiting = same === 1 ? "1 agent on it is paused until someone resumes it" : `${same} agents on it are paused until someone resumes them`;
  const head = `Agents paused: “${label}” hit its limit. ${waiting}.`;
  const others = hit.length > same ? ` ${hit.length - same} more paused on other accounts.` : "";
  return { level: "danger", text: `${head}${others}${a ? ` ${otherAccount(accounts, a, nowSec, "stop", new Set(hit.map(keyOf)))}` : ""}` };
}
