// The top-of-window warning when a Claude or Codex account nears a plan limit: which account,
// which window, and what happens next in plain words. Readings come from Settings → Accounts'
// meters, so this says nothing an account's meter doesn't show.
import { daysLeft, shownAsSaved, span, spendWindow, TOKEN_WARN_DAYS, tokenEndsSoon, usagePercent, type AccountView, type Window } from "./accounts";
import { toUiError } from "./logic";

export type LimitLevel = "info" | "warn" | "danger";

export interface LimitBanner {
  level: LimitLevel;
  text: string;
  /** The destination offered by Move paused agents. */
  moveTo?: string;
  /** What a closed banner is remembered by: its level and accounts, so a new level or account shows again. */
  key?: string;
}

export interface UsageLimitBanner extends LimitBanner {
  count: string;
  reset?: string;
  room?: string;
  plan?: string;
  /** What the person can do. Without its countdown, which `resets` carries. */
  action?: string;
  /** The nearly full limit that resets last (monthly spend counts as last), with its reset time if
   *  that is known. */
  resets?: string;
  /** The account whose agents the plan would move, when it names somewhere to move them. */
  moveFrom?: string;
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

function usageLine(a: AccountView, w: Window): string {
  return `${accountName(a)} is at ${usagePercent(w.used_percent)}% of its ${WINDOW_NAMES[w.name] ?? w.name} limit.`;
}

/** How the banners name an account: this Mac's own login by its label, another by provider and label. */
function accountName(a: AccountView): string {
  return a.id === `${a.provider}-default` ? a.label : `${PROVIDER[a.provider]} account “${a.label}”`;
}

/** The banner naming each account whose sign-in check says it is signed out (a one-year token
 * past its end date included), then each whose token ends within `TOKEN_WARN_DAYS`; null when
 * none does. One being signed in again in Terminal isn't named: its card says what it waits for.
 * An account Yoke couldn't check isn't named: Settings says so on its card. */
export function signedOutBanner(accounts: AccountView[], nowSec: number): LimitBanner | null {
  const out = accounts.filter((a) => a.sign_in === "out" && !a.pending);
  const soon = accounts.filter((a) => !out.includes(a) && a.logged_in && a.token_ends != null && a.token_ends > nowSec && tokenEndsSoon(a, nowSec));
  if (!out.length && !soon.length) return null;
  const and = (names: string[]) => (names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
  const lines: string[] = [];
  if (out.length) {
    const list = and(out.map(accountName));
    lines.push(out.length === 1 ? `${list} is signed out and needs to sign in again.` : `${list} are signed out and need to sign in again.`);
  }
  if (soon.length) {
    const first = Math.min(...soon.map((a) => a.token_ends!));
    const d = daysLeft(first, nowSec);
    const when = d <= 1 ? "within a day" : `in ${d} days`;
    const list = and(soon.map(accountName));
    lines.push(soon.length === 1 ? `The one-year token of ${list} ends ${when}. Renew it in Settings.` : `The one-year tokens of ${list} end within ${TOKEN_WARN_DAYS} days, the first ${when}. Renew them in Settings.`);
  }
  // A closed warning shows again once its token is down to its last day.
  const key = JSON.stringify([...out.map((a) => a.id).sort(), ...soon.map((a) => `token:${a.id}:${daysLeft(a.token_ends!, nowSec) <= 1 ? 1 : TOKEN_WARN_DAYS}`).sort()]);
  return { level: out.length ? "danger" : "warn", text: lines.join(" "), key };
}

/** Two readings of one window's reset time are less than this many seconds apart: Codex has given the
 * same window a time a second later. The shortest window it could report lasts a minute. */
const SAME_RESET_SEC = 5;

/** Whether a usage warning closed at key `closed` stays closed at `now`: the same level and accounts,
 * in the same window. */
export function usageStillClosed(closed: string, now: string): boolean {
  if (closed === now) return true;
  try {
    const [was, is] = [JSON.parse(closed), JSON.parse(now)] as [LimitLevel, string[], number | string, string][];
    return was[0] === is[0] && String(was[1]) === String(is[1]) && was[3] === is[3]
      && typeof was[2] === "number" && typeof is[2] === "number" && Math.abs(is[2] - was[2]) < SAME_RESET_SEC;
  } catch {
    return false;
  }
}

/** Start with the closest limit and include the Claude warning when it needs hand-off advice.
 * Already-paused agents have their own banner with a visible move action. */
export function limitBanner(accounts: AccountView[], nowSec: number, switchAt: number | null = 90, stopped = false): UsageLimitBanner | null {
  // This Mac's own login on a saved account is counted once, as that account (Settings shows it so).
  const signedIn = accounts.filter((a) => a.logged_in && !shownAsSaved(a, accounts));
  const near = signedIn.flatMap((a) => {
    const w = worstWindow(a, nowSec);
    const level = w && levelOf(w.used_percent);
    return w && level ? [{ a, w, level }] : [];
  });
  const top = near.sort((x, y) => y.w.used_percent - x.w.used_percent)[0];
  if (!top) return null;
  const subject = near.find(({ a }) => a.provider === "claude") ?? top;
  const { a, w } = subject;
  const mixed = subject !== top;
  const text = mixed ? `${usageLine(top.a, top.w)} ${usageLine(a, w)}` : usageLine(a, w);
  const count = signedIn.length === 1 ? "1 account near limit" : `${near.length} of ${signedIn.length} accounts near limit`;
  // Only show one countdown when it belongs to the whole reading. Monthly spend has no known reset.
  const reset = !mixed && Number.isFinite(w.resets_at) ? `Resets in ${span(w.resets_at - nowSec)}` : undefined;
  // The chip keeps the highest severity even when the actionable hand-off advice is for Claude.
  // The reset ends the episode: the same reading after it is a new warning, shown again. Monthly
  // spend has no known reset, so the calendar month stands in for it.
  const episode = Number.isFinite(top.w.resets_at) ? top.w.resets_at : new Date(nowSec * 1000).toISOString().slice(0, 7);
  const key = JSON.stringify([top.level, near.map(({ a }) => a.id).sort(), episode, top.w.name]);
  const banner = { level: top.level, text, count, reset, key };
  if (stopped) return { ...banner, plan: "Wait until Yoke resumes.", action: "Resume when you’re ready." };
  const account = mixed ? "Claude account" : "account";
  const wait = `or wait for this ${account}’s limit to reset.`;
  // Waiting frees the account only once every limit it is near has reset.
  const spend = spendWindow(a);
  const last = [...(a.meter?.windows ?? []), ...(spend ? [spend] : [])]
    .filter((x) => x.resets_at > nowSec && levelOf(x.used_percent))
    .reduce((x, y) => (y.resets_at > x.resets_at ? y : x), w);
  // Monthly spend has no known reset.
  const says = [last.name === w.name ? "" : "is nearly full too", Number.isFinite(last.resets_at) ? `resets in ${span(last.resets_at - nowSec)}` : ""].filter(Boolean);
  const resets = says.length ? `This ${account}’s ${WINDOW_NAMES[last.name] ?? last.name} limit ${says.join(", and ")}.` : undefined;
  if (a.provider === "codex") {
    // A Claude account near its limit would be the subject, so one signed in here has room.
    const add = signedIn.some((o) => o.provider === "claude") ? "Add a Claude agent" : "Add a Claude account in Settings → Accounts";
    return { ...banner, plan: "Keep Codex agents on their current accounts.", action: `${add} to keep work going, ${wait}`, resets };
  }

  // Use the same room cutoff as the watcher. When proactive moves are off, agents can still move
  // after they pause on a limit.
  const ceiling = switchAt ? Math.min(switchAt, 80) : 80;
  const { known, unread } = moveTargets(signedIn, a, nowSec, new Set(), ceiling);
  // Moves are off, or not read yet: there is no plan to tell.
  if (switchAt === null && (known.length || unread)) return { ...banner, action: `Choose when Yoke moves agents in Settings → Usage limits, ${wait}`, resets };
  const agent = mixed ? "Claude agents" : "agents";
  const room = known.length === 1 ? `1 ${account} has room` : `${known.length} ${account}s have room`;
  const timing = switchAt && w.used_percent < switchAt ? `At ${switchAt}%, ` : "";
  const condition = switchAt ? "one at a time" : "if they pause on a limit";
  // The banner starts at 80% use, so choosing 80% moves agents now.
  const action = timing ? "To move agents sooner, choose 80% in Settings → Usage limits."
    : switchAt ? "To give agents more room, add another Claude account in Settings → Accounts."
    : "To move agents before they pause, choose 80% in Settings → Usage limits.";
  const target = known[0];
  if (target) {
    const move = timing ? `${timing}move` : "Move";
    const plan = `${move} eligible ${agent} to ${target.label} ${condition}.`;
    return { ...banner, room, plan, action, resets, moveFrom: a.id };
  }
  if (unread) {
    const attempt = timing ? `${timing}try` : "Try";
    const plan = `${attempt} moving eligible ${agent} to “${unread.label}” ${condition}. Yoke hasn’t read its plan usage yet.`;
    return { ...banner, plan, action, resets, moveFrom: a.id };
  }
  const claudeCount = signedIn.filter((account) => account.provider === "claude").length;
  const allNear = claudeCount > 1 && near.filter(({ a }) => a.provider === "claude").length === claudeCount;
  return {
    ...banner,
    room: allNear ? `All ${claudeCount} Claude accounts are near their limits` : "No other Claude account has room",
    plan: `Keep ${agent} on their current accounts.`,
    action: `Add another Claude account in Settings → Accounts, ${wait}`,
    resets,
  };
}

/** `b` with whether its moves need the person, which only the move plan says: an agent that waits
 * for them moves only by Move paused agents. Nothing is said of it until the plan is read (null). */
export function withPlanStep(b: UsageLimitBanner | null, plan: PlannedAgent[] | null): UsageLimitBanner | null {
  if (!b?.moveFrom || !plan) return b;
  const held = plan.some((p) => p.how === "held" && p.account === b.moveFrom);
  return { ...b, action: `${held ? "If an agent waiting for you pauses on its limit, press Move paused agents." : "You don’t need to do anything."} ${b.action}` };
}

/** How the core's `agent_move_plan` says a move would treat an agent, or why it stays. */
export type PlanHow = "replaced" | "held" | "kept" | "concierge" | "codex" | "not_yours" | "unsaved" | "not_running";

export interface PlannedAgent {
  project: string;
  cook: string;
  account: string;
  how: PlanHow;
}

const STAYS: Partial<Record<PlanHow, string>> = {
  kept: "you keep it paused",
  concierge: "the Concierge",
  codex: "Codex",
  not_yours: "not confirmed as yours",
  unsaved: "an account Yoke hasn’t saved",
  not_running: "not running",
};

/** How the banner names agents: by a name the person gave one, or else counted by project, since an
 * agent's kitchen name isn't one people set up or know. `project` is null when only one is involved. */
export interface AgentNames {
  given: (p: { project: string; cook: string }) => string | null;
  project: (id: string) => string | null;
}

const UNNAMED: AgentNames = { given: () => null, project: () => null };

/** ["Ada", "2 agents in Yoke", "an agent in Site"]: the named ones, then the rest counted per project
 * (by id, so two projects that share a name keep their own counts). */
function whoOf(list: readonly { project: string; cook: string }[], names: AgentNames): string[] {
  const named: string[] = [];
  const counts = new Map<string, number>();
  for (const p of list) {
    const given = names.given(p);
    if (given) named.push(given);
    else counts.set(p.project, (counts.get(p.project) ?? 0) + 1);
  }
  const rest = [...counts].map(([id, n]) => {
    const where = names.project(id);
    return `${n === 1 ? "an agent" : `${n} agents`}${where ? ` in ${where}` : ""}`;
  });
  return [...named, ...rest];
}

/** The banner's lines about the agents on `account`: which a new agent replaces, which wait for the
 * person, and which stay and why. */
export function planLines(plan: PlannedAgent[], account: string, names: AgentNames = UNNAMED): string[] {
  const here = plan.filter((p) => p.account === account);
  const of = (how: PlanHow) => whoOf(here.filter((p) => p.how === how), names);
  const lines: string[] = [];
  const replaced = of("replaced").join(", ");
  if (replaced) lines.push(`Replaced by a new agent with the same tickets: ${replaced}.`);
  const held = of("held").join(", ");
  if (held) lines.push(`Wait for you after a Move back or a failed move: ${held}.`);
  // The swarm's own name for the Concierge isn't the one people see, so it goes by its role. Each
  // other item carries its own reason, so a name never reads as staying for no reason.
  const stays = (Object.keys(STAYS) as PlanHow[]).flatMap((how) => {
    if (!here.some((p) => p.how === how)) return [];
    if (how === "concierge") return ["the Concierge"];
    return of(how).map((who) => `${who} (${STAYS[how]})`);
  }).join(", ");
  if (stays) lines.push(`Stay: ${stays}.`);
  return lines;
}

/** What a screen reader is told: the banner without its countdown, which changes every minute and
 * isn't news on its own. */
export function announcement(b: UsageLimitBanner | null): string {
  if (!b) return "";
  return [b.text, b.room && `${b.room}.`, b.plan && `What Yoke will do. ${b.plan}`, b.action && `What you can do. ${b.action}`].filter(Boolean).join(" ");
}

/** Where agents could go instead of `a`: a same-kind signed-in account with room, one whose
 * usage isn't known yet, or none.
 * Accounts in `full` have cooks paused on a limit, so they have no room whatever they read. */
function otherAccount(accounts: AccountView[], a: AccountView, nowSec: number, full: Set<string>): string {
  const kind = PROVIDER[a.provider];
  const { roomy, unread } = roomFor(accounts, a, nowSec, full);
  if (roomy) return `“${roomy.label}” is also signed in and has room.`;
  if (unread) return `“${unread.label}” is also signed in; its usage isn't known yet.`;
  return `There's no other ${kind} account with room, so Yoke will stop working soon. Add one in Settings → Accounts.`;
}

/** `ids` with the other name of any login in it: this Mac's own login and the saved account it is
 * signed in to are one login, paused together (as the limit mover counts them). */
export function withTwin(accounts: AccountView[], ids: Set<string>): Set<string> {
  const mac = accounts.find((x) => x.same_login_as);
  const saved = accounts.find((x) => x.mac_login);
  if (mac && saved && (ids.has(mac.id) || ids.has(saved.id))) return new Set([...ids, mac.id, saved.id]);
  return ids;
}

/** Other signed-in accounts of `a`'s kind, with one that has room and one whose usage isn't known yet. */
function roomFor(accounts: AccountView[], a: AccountView, nowSec: number, full: Set<string>): { others: AccountView[]; roomy?: AccountView; unread?: AccountView } {
  // One with no reading yet is unknown, not empty.
  // This Mac's own login and the saved account it is signed in to are one login: neither is room for the other.
  const twin = (o: AccountView) => (!!a.same_login_as && !!o.mac_login) || (!!a.mac_login && !!o.same_login_as);
  const others = accounts.filter((o) => o.id !== a.id && o.provider === a.provider && o.logged_in && !full.has(o.id) && !shownAsSaved(o, accounts) && !twin(o));
  return {
    others,
    roomy: others.find((o) => o.meter && (worstWindow(o, nowSec)?.used_percent ?? 0) < 80),
    unread: others.find((o) => !o.meter),
  };
}

/** The most-used plan window still running, or 0 with none. */
const planUsed = (o: AccountView, nowSec: number) =>
  Math.max(0, ...(o.meter?.windows ?? []).filter((w) => w.resets_at > nowSec).map((w) => w.used_percent));

/** Match the mover's destination order: no sign-in warning, a spend cap below the room cutoff,
 * the least-used plan window first, and an unread one last. */
function moveTargets(accounts: AccountView[], a: AccountView, nowSec: number, full: Set<string>, ceiling: number) {
  const open = roomFor(accounts, a, nowSec, full).others.filter((o) => !o.warning && (o.spend?.used_percent ?? 0) < ceiling);
  const known = open.filter((o) => o.meter && planUsed(o, nowSec) < ceiling).sort((x, y) => planUsed(x, nowSec) - planUsed(y, nowSec));
  return { known, unread: open.find((o) => !o.meter) };
}

/** A cook kitchen reports as paused: its pause reason and the account it runs on. */
export interface PausedCook {
  paused: string;
  backend?: string | null;
  /** Yoke's saved account id; absent for the kitchen's usual login. */
  account?: string | null;
  /** The kitchen's host when it isn't this Mac; its usual login is that host's, not this Mac's. */
  host?: string | null;
  /** Its project and name, to match the agents Yoke's watcher leaves alone. */
  project?: string;
  name?: string;
}

/** An agent the person keeps paused on its limit, from its ⋯ menu: nothing moves it. */
export interface KeptCook {
  project: string;
  cook: string;
}

/** An agent Yoke's watcher won't move on its own: its last move failed, or a person moved it back. */
export interface HeldCook {
  project: string;
  cook: string;
  /** When the watcher tries it again (seconds), after a move that couldn't start. */
  retry_at?: number;
}

/** Kitchen's pause text starts with the CLI's error type ("rate_limit: You've hit…"), or is that
 * reason as JSON. A plan or spend limit is `rate_limit` or `billing_error`; other errors ("exceed
 * context limit") aren't limits whatever they say. A Codex pause is the agent's last message, then
 * "Codex error:" and the error; only the error part can say it hit a usage limit. The Rust watcher
 * (`is_limit_pause`) keeps the same rule for Claude; both test against limitPauseCases.json. */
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

/** Whether a paused-agents banner closed at `closed` stays closed at `key`: only an account that
 *  wasn't paused when it was closed shows it again, so projects whose status is still being read
 *  after a reload don't bring it back. */
export function pausedStillClosed(closed: string | undefined, key: string): boolean {
  const ids = (k: string | undefined): string[] | null => {
    try {
      const v: unknown = JSON.parse(k ?? "");
      return Array.isArray(v) && v[0] === "paused" && Array.isArray(v[1]) ? (v[1] as string[]) : null;
    } catch {
      return null;
    }
  };
  const was = ids(closed);
  const now = ids(key);
  return !!was && !!now && now.every((id) => was.includes(id));
}

/** The red banner when kitchen has paused cooks on a limit; it outranks the usage banner, since
 * a spend limit shows nowhere else. Null when no cook is paused on one. */
export function pauseBanner(accounts: AccountView[], cooks: PausedCook[], nowSec: number, held: HeldCook[] = [], switchAt: number | null = 90, stopped = false, kept: KeptCook[] = [], movePaused = true): LimitBanner | null {
  const hit = cooks.filter(isLimit);
  if (!hit.length) return null;
  const c = hit[0];
  // This Mac's own login folded into a saved account is that account here, as in Settings.
  const mac = accounts.find((x) => x.same_login_as);
  const saved = accounts.find((x) => x.mac_login);
  const folded = !!mac && !!saved && shownAsSaved(mac, accounts);
  const loginOf = (x: PausedCook) => (folded && keyOf(x) === mac!.id ? saved!.id : keyOf(x));
  const id = loginOf(c);
  const key = JSON.stringify(["paused", [...new Set(hit.map(loginOf))].sort()]);
  // Accounts lists this Mac's logins; a remote kitchen's usual login is none of them.
  const a = c.account || !remoteOf(c) ? accounts.find((x) => x.id === id) : undefined;
  const label = a?.label ?? (c.account ? "an account" : loginName(c));
  const same = hit.filter((x) => loginOf(x) === id).length;
  const waiting = same === 1 ? "1 agent on it is paused until someone resumes it" : `${same} agents on it are paused until someone resumes them`;
  const head = `Agents paused: “${label}” hit its limit. ${waiting}.`;
  const others = hit.length > same ? ` ${hit.length - same} more paused on other accounts.` : "";
  if (!a) return { level: "danger", text: `${head}${others}`, key };
  const full = withTwin(accounts, new Set(hit.map(keyOf)));
  // Yoke moves only Claude agents; a Codex agent's conversation stays with its own login.
  const manualTargets = a.provider === "claude" ? moveTargets(accounts, a, nowSec, full, 80) : undefined;
  const manual = manualTargets?.known[0] ?? manualTargets?.unread;
  if (!manual) return { level: "danger", text: `${head}${others} ${otherAccount(accounts, a, nowSec, full)}`, key };
  if (stopped) return { level: "danger", text: `${head}${others} Resume Yoke to move paused agents.`, key };

  const heldAs = (x: PausedCook) => held.find((h) => h.project === x.project && h.cook === x.name);
  const keptAs = (x: PausedCook) => kept.some((k) => k.project === x.project && k.cook === x.name);
  const allClaude = hit.filter((x) => providerOf(x) === "claude");
  // Neither the watcher nor the button moves an agent the person keeps paused.
  const claude = allClaude.filter((x) => !keptAs(x));
  const keptCount = allClaude.length - claude.length;
  const keptLine = keptCount === 1 ? " You keep 1 of them paused." : keptCount ? ` You keep ${keptCount} of them paused.` : "";
  if (allClaude.length && !claude.length) return { level: "danger", text: `${head}${others}${keptLine} Yoke won't move ${keptCount === 1 ? "it" : "them"}.`, key };
  const waits = claude.every(heldAs);
  // The button ignores the proactive threshold, and moves paused agents whatever Settings says
  // about the watcher moving them.
  const automaticTargets = !waits && movePaused && switchAt !== null
    ? moveTargets(accounts, a, nowSec, full, Math.min(switchAt || 80, 80))
    : undefined;
  const automatic = automaticTargets?.known[0] ?? automaticTargets?.unread;
  const press = `Press Move paused agents to move them to “${manual.label}”.`;
  let next = press;
  const retries = claude.map((x) => heldAs(x)?.retry_at);
  if (waits && claude.length && retries.every((at) => at !== undefined)) {
    const minutes = Math.max(1, Math.ceil((Math.min(...(retries as number[])) - nowSec) / 60));
    next = `A move didn't start: Yoke tries again on its own in ${minutes === 1 ? "a minute" : `${minutes} minutes`}. Press Move paused agents to move them to “${manual.label}” now.`;
  } else if (waits) next = `Yoke won't move them on its own after a Move back or a move that needs checking, and waits an hour after a move that couldn't start: press Move paused agents to move them to “${manual.label}”.`;
  else if (automatic) {
    next = `Yoke is moving its agents to “${automatic.label}”, one at a time.`;
    if (automatic.id !== manual.id) next += ` ${press}`;
  } else if (!movePaused) next = `${press} Yoke moves paused agents on its own only if you turn that on in Settings → Usage limits.`;
  else if (switchAt !== null) next = `Yoke needs more room to move them automatically. ${press}`;
  return { level: "danger", text: `${head}${others}${keptLine} ${next}`, moveTo: manual.label, key };
}

/** The latest move of a limit-paused agent, as the core's `agent_last_move` gives it. */
export interface LastMove {
  at: number;
  project: string;
  cook: string;
  from: string;
  from_label: string;
  to: string;
  to_label: string;
  /** The replacement's name, when one took over under a new name. */
  renamed?: string;
  /** How full the old account was when a still-running agent was moved at the switch threshold. */
  at_percent?: number;
}

/** How long after a move the banner offers Move back. */
const MOVED_FOR_SEC = 24 * 3600;

/** The line above Move back, for a day after the move; null when there is none to offer. The agent
 * goes by the name the person gave it, else as an agent in its project. */
export function movedLine(last: LastMove | null, nowSec: number, names: AgentNames = UNNAMED): string | null {
  if (!last || nowSec - last.at > MOVED_FOR_SEC) return null;
  const why = last.at_percent ? `reached ${last.at_percent}% of its limit` : "hit its limit";
  const where = names.project(last.project);
  const who = names.given(last) ?? (last.cook === "sous" ? "the lead agent" : `an agent${where ? ` in ${where}` : ""}`);
  const moved = `Yoke moved ${who} from “${last.from_label}” to “${last.to_label}” when “${last.from_label}” ${why}.`;
  return last.renamed ? `${moved} A new agent continues its work there.` : moved;
}

/** How long the banner can say a lead move is under way: the core's watcher (WATCH_EVERY in
 * src-tauri/src/limit_move.rs, a minute) reports a lead that hasn't resumed on the new account as a
 * problem after two of its checks. */
export const LEAD_PENDING_FOR_SEC = 120;

/** What to say once a move command comes back with the swarm holding a request to move the lead:
 * the lead's conversation continues on the new account only once it resumes there. `back` is the
 * move being undone, for Move back. It stays true once the move finishes, since the core doesn't
 * report a finished move back. Null for any other result. */
export function leadPendingLine(result: unknown, back: LastMove | null): string | null {
  if ((result as { state?: unknown } | null)?.state !== "lead_pending") return null;
  const to = back ? ` back to “${back.from_label}”` : " to another account";
  return `Yoke started moving the lead agent${to}. Its conversation continues there once it resumes.`;
}

/** A handover the core logged as needing attention, and the agent it was moving. */
export interface HandoffFailure { at: number; detail: string; project: string; cook: string }

/** One line per distinct problem, led by who it is about: the core's words name no agent, so two
 * agents' identical problems would otherwise read as one with no way to tell whom to check. */
export function handoffLines(failures: readonly HandoffFailure[], names: AgentNames): string[] {
  const byDetail = new Map<string, HandoffFailure[]>();
  for (const f of failures) byDetail.set(f.detail, [...(byDetail.get(f.detail) ?? []), f]);
  return [...byDetail].map(([detail, list]) => {
    const who = whoOf(list, names).join(", ");
    // Only Yoke's own "an agent in …" gets a capital; a name the person gave stays as they wrote it.
    return `${who.startsWith("an agent") ? `A${who.slice(1)}` : who}: ${detail}`;
  });
}

const MOVE_FAILED = "Yoke couldn't move the agent";

/**
 * What a failed Move paused agents or Move back press says under its button: the core's own
 * plain-words reason, or the stop's refusal; anything else is raw output, so it gets a plain line.
 */
export function moveProblem(e: unknown): string {
  const { kind, message } = toUiError(e);
  if (kind === "stopped") return message;
  const text = message.replace(/^command failed: /, "");
  return text.startsWith(MOVE_FAILED) ? text : `${MOVE_FAILED}. Look at the agent in its project, then try again.`;
}
