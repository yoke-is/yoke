// The top-of-window warning when a Claude or Codex account nears a plan limit: which account,
// which window, and what happens next in plain words. Readings come from Settings → Accounts'
// meters, so this says nothing an account's meter doesn't show.
import { span, type AccountView, type Window } from "./accounts";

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

/** An account's most-used window that hasn't reset since it was read. */
export function worstWindow(a: AccountView, nowSec: number): Window | null {
  let worst: Window | null = null;
  for (const w of a.meter?.windows ?? []) if (w.resets_at > nowSec && (!worst || w.used_percent > worst.used_percent)) worst = w;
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
  const resets = `resets in ${span(w.resets_at - nowSec)}`;
  // Another signed-in account of the same kind under 80%; one with no reading yet is unknown, not empty.
  const others = accounts.filter((o) => o.id !== a.id && o.provider === a.provider && o.logged_in);
  const roomy = others.find((o) => o.meter && (worstWindow(o, nowSec)?.used_percent ?? 0) < 80);
  const unread = others.find((o) => !o.meter);
  const next =
    level === "info"
      ? `Agents keep working; at 100% they pause until it ${resets}.`
      : `Agents on it pause at 100% until it ${resets}.`;
  const other = roomy
    ? `“${roomy.label}” is also signed in and has room.`
    : unread
      ? `“${unread.label}” is also signed in; its usage isn't known yet.`
      : level === "info"
      ? `There's no other ${kind} account to move to: add one in Settings → Accounts.`
      : `There's no other ${kind} account signed in, so Yoke will stop working soon. Add one in Settings → Accounts.`;
  return { level, text: `${head} ${next} ${other}` };
}
