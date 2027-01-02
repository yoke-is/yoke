import namePool from "../src-tauri/agent-names.txt?raw";
// Add agent's logic, without DOM: the aliases it suggests and the words for
// each state of the Plow chat list.

import { hasWork } from "./agentLogic";
import type { AgentState } from "./logic";
import type { DesktopApp } from "./openInApp";

/** The name of the button that opens the sheet for adding agents, and of that sheet. The File menu has it in src/shortcuts.json. */
export const CONNECT_SUBSCRIPTION = "Connect your Claude Code or Codex subscription";

/** One Plow chat this Mac's agent line is in, as `list_plow_chats` names it. */
export interface PlowChat {
  uid: string;
  name: string;
  members: string[];
  /** Whom a message reaches besides you: other agents, other people, or no one. */
  kind: "agent" | "people" | "own_line";
  /** The people other than you in it. */
  people: string[];
}

export type ChatList =
  | { state: "ready"; chats: PlowChat[] }
  | { state: "no_plow" }
  | { state: "signed_out"; detail: string };

/** The longest alias the app accepts. */
const MAX = 32;

/** "Grok 4 (beta)" → "grok-4-beta": lowercase letters, digits and dashes, or "agent". */
export function slugAlias(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX)
    .replace(/-+$/, "");
  return slug || "agent";
}

/** The alias for a chat named `name`, not one of `taken`: "grok", else "grok-2", "grok-3"… */
export function deriveAlias(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = slugAlias(name);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const end = `-${n}`;
    const alias = `${base.slice(0, MAX - end.length).replace(/-+$/, "")}${end}`;
    if (!used.has(alias)) return alias;
  }
}

/** The command that prints this Mac's chats with their IDs. */
export function listCommand(plowHome: string | null): string {
  const home = plowHome ? `PLOW_HOME=${/^[\w/.-]+$/.test(plowHome) ? plowHome : `'${plowHome.replace(/'/g, `'\\''`)}'`} ` : "";
  return `${home}plow chat list --pretty`;
}

/** "Patrick", "Patrick and Sam", "Ada, Patrick and Sam". */
export function andList(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** What Add agent asks before adding a chat with people in it. */
export function reachesPeople(c: PlowChat): string {
  if (!c.people.length) return "Yoke can't tell who is in this chat. Messages you @ will reach everyone in it.";
  return `This chat includes ${andList(c.people)}. Messages you @ will reach them.`;
}

/** The alias Add agent gives a chat: from its name, or "me" for the chat with just you. */
export function aliasFor(c: PlowChat, taken: Iterable<string>): string {
  return deriveAlias(c.kind === "own_line" ? "me" : c.name, taken);
}

/** A list with nothing to pick: one plain sentence saying what to do next, and the command it
 *  asks the person to run in Terminal, if any. Null when there are chats. */
export function listProblem(list: ChatList | { state: "error"; message: string }): { text: string; command: string | null } | null {
  const say = (text: string, command: string | null = null) => ({ text, command });
  switch (list.state) {
    case "ready":
      if (!list.chats.length) return say("Your Plow agent isn't in any chats yet: add it to a chat with the agent you want, such as Grok, then click Try again.");
      return list.chats.some((c) => c.kind === "agent") ? null : say("None of your Plow chats has another agent in it yet: add one, such as Grok, to a chat with your Plow agent, then click Try again.");
    case "no_plow":
      return say("Plow isn't installed on this Mac: install it, run this in Terminal, then click Try again.", "plow setup");
    case "signed_out":
      return say("Plow isn't signed in on this Mac: run this in Terminal, or set Plow home in Settings to your agent's folder, then click Try again.", "plow setup");
    case "error":
      return say(`Yoke couldn't load your Plow chats (${list.message}): click Try again, or enter a chat ID manually.`);
  }
}

/** The runtimes Add agent can start a cook on, as kitchen's `--backend` names them. */
export type HireBackend = "claude" | "codex";

/** One tile in Add agent's grid: a cook Yoke starts, a Plow chat, an agent only its own app runs, or one not offered yet. */
export interface AgentType {
  key: "claude" | "codex" | "plow" | "grok" | "muse";
  label: string;
  blurb: string;
  action: { kind: "hire"; backend: HireBackend } | { kind: "plow" } | { kind: "app"; app: DesktopApp } | { kind: "soon" };
}

export const AGENT_TYPES: AgentType[] = [
  { key: "claude", label: "Claude", blurb: "Works in this project", action: { kind: "hire", backend: "claude" } },
  { key: "codex", label: "Codex", blurb: "Works in this project", action: { kind: "hire", backend: "codex" } },
  { key: "plow", label: "Plow agent", blurb: "From your Plow chats", action: { kind: "plow" } },
  { key: "grok", label: "Grok", blurb: "In its own app for now", action: { kind: "app", app: "grok" } },
  { key: "muse", label: "Muse", blurb: "Coming soon", action: { kind: "soon" } },
];

export const AGENT_NAMES: readonly string[] = Object.freeze(namePool.trim().split(/\s+/));

/** One shared pool across runtimes; names stay unique without relying on letter case. */
export function nextCookName(taken: Iterable<string>): string {
  const used = new Set([...taken].map((name) => name.trim().toLowerCase()));
  for (let n = 1; ; n++) {
    for (const name of AGENT_NAMES) {
      const candidate = n === 1 ? name : `${name}-${n}`;
      if (!used.has(candidate.toLowerCase())) return candidate;
    }
  }
}

/** What `agent_models` offers for one runtime: the swarm runtime's model names, the efforts,
 *  and what this project's last agent of that runtime started with. */
export interface ModelOffer {
  models: string[];
  efforts: string[];
  saved: { model?: string; effort?: string };
}

const EFFORT_WORDS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

/** "opus" → "Opus"; a full model id stays as kitchen gave it. */
export function modelLabel(id: string): string {
  return /^[a-z]+$/.test(id) ? id[0].toUpperCase() + id.slice(1) : id;
}

/** A model as a runtime's session log names it, short: "claude-opus-5-5" → "Opus 5.5", any of
 *  OpenAI's → "Codex"; one it doesn't know stays as it is. */
export function writtenBy(id: string): string {
  const claude = /^(?:.*[./])?claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?![\d])/.exec(id);
  if (claude) return `${modelLabel(claude[1])} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  return /^(?:gpt|codex|o\d)\b/.test(id) ? "Codex" : id;
}

export function effortLabel(id: string): string {
  return EFFORT_WORDS[id] ?? id;
}

/** "Opus, high effort", "Opus" or "High effort"; "" when the runtime chooses both. */
export function modelText(model?: string | null, effort?: string | null): string {
  const e = effort ? `${effortLabel(effort).toLowerCase()} effort` : "";
  if (!model) return e ? e[0].toUpperCase() + e.slice(1) : "";
  return e ? `${modelLabel(model)}, ${e}` : modelLabel(model);
}

/** What `agent_hire` came to: started, or something to fix first. The fix is a Host setup step Yoke
 *  runs itself (`setup`), else `commands` to run in Terminal, one each. */
export type Hire = { state: "hired" } | { state: "problem"; message: string; commands: string[]; setup: SetupFix | null };

/** What an Owner guest's `guest_hire` came to: started, starting by itself, or waiting for the
 *  host's Approve, which an older Yoke on their Mac asks for. */
export type GuestHire = { state: "added" | "starting" | "waiting"; name: string };

/** An Owner guest's new agent the host kept until it starts, and how it went. */
export type HeldHire = { id: string; name: string } & ({ state: "waiting" } | { state: "starting" } | { state: "room" } | { state: "added" } | { state: "refused"; error: string });

/** What Add agents says about one of those. */
export function heldHireText(x: HeldHire): string {
  if (x.state === "waiting") return `${x.name} waits for the owner's approval.`;
  if (x.state === "starting") return `${x.name} starts on the owner's Mac when it's its turn.`;
  if (x.state === "room") return `${x.name} waits for room on the owner's Mac and starts by itself.`;
  if (x.state === "added") return `Added ${x.name} on the owner's Mac. It shows under Agents when it's ready.`;
  return `${x.name} wasn't added: ${x.error}`;
}

/** What Add agents says once the host's Yoke has answered `guest_hire`. */
export function guestHireText(r: GuestHire): string {
  if (r.state === "starting") return `${r.name} starts by itself on the owner's Mac. How it went shows here.`;
  return r.state === "added"
    ? `Added ${r.name} on the owner's Mac. It shows under Agents when it's ready.`
    : `Asked the owner to add ${r.name}. Nothing starts until they approve it; their answer shows here.`;
}

/** The two places an Owner guest's new agent can run: their own Mac, or the host's, which is a request. */
export const whoseMac = {
  mine: ["On my Mac", "Runs here, on your own Claude or Codex login. Nobody has to approve it."],
  theirs: ["Ask for one on the owner's Mac", "A request. It runs there, on the owner's login, not yours."],
  request: "This sends the owner a request for an agent on their Mac, not on yours. It would run there on their Claude or Codex login, and their Yoke notes that you asked. It starts by itself, or once their Mac has room for it. If their Yoke asks them first, this window says so.",
} as const;

/** What Add agents says of the person's own agent, for the joined project `project`. */
export function ownAgentHelp(project: string): string {
  return `Your own agent runs on this Mac, on your own Claude or Codex login, in a new folder unless you choose another. It joins ${project} under your name, with nobody to ask. People there can write to it with @ and its name; Settings → Autonomy says whether each message waits for your Approve.`;
}

/** A folder as Works in lists it: its own name first, which a narrow list still shows. */
export function folderLabel(path: string): string {
  const parts = path.split("/").filter(Boolean);
  const name = parts.pop();
  return name ? `${name} (/${parts.join("/")})` : path;
}

/** What Add agents says once `name` has started in `at`, a folder or a project of the person's own. */
export function ownAgentStarted(name: string, at: string, project: string): string {
  return `Started ${name} on this Mac, in ${at}. It shows in ${project} under your name once the Yoke that runs ${project} takes it in. `;
}

/** The Host setup steps Add agent can run in place of a command. */
export type SetupFix = "claude" | "sign_in";

/** The button for a hire problem's setup step, and what to say once it has run. */
export function setupFixText(step: SetupFix): { label: string; busy: string; done: string } {
  return step === "claude"
    ? { label: "Install Claude Code", busy: "Installing Claude Code…", done: "Claude Code is installed. Click Add again." }
    : { label: "Sign in to Claude…", busy: "Opening the sign-in…", done: "Sign in in the Terminal window that opened, then click Add again." };
}

/** Where an in-app sign-in stands, as `account_signin_poll` reports it. */
export type Signin =
  | { state: "idle" }
  | { state: "starting"; provider: HireBackend }
  | { state: "open"; provider: HireBackend; url: string; code: string | null }
  | { state: "needs_name"; provider: HireBackend }
  | { state: "saved"; account: { id: string; provider: HireBackend; label: string }; signed_in_as?: string }
  /** Signed in on another of the person's Macs, which now has `logins` Claude logins. */
  | { state: "saved_there"; host: string; logins: number }
  | { state: "failed"; provider: HireBackend; message: string };

/** What an account picker needs of an account (a subset of Settings' `AccountView`). */
export interface PickableAccount {
  id: string;
  provider: string;
  label: string;
  dir: string;
  email: string | null;
  logged_in: boolean;
  sign_in?: "in" | "out" | "unchecked" | null;
  meter: { windows: { used_percent: number; resets_at: number }[] } | null;
  /** This Mac's own Claude login only: the saved account it is signed in to. */
  same_login_as?: string | null;
  /** A saved Claude account that this Mac's own Claude login is signed in to too. */
  mac_login?: boolean;
}

type Linkable = Pick<PickableAccount, "logged_in" | "sign_in" | "same_login_as" | "mac_login">;

/** The saved account whose card stands for `a`, this Mac's own Claude login signed in to it.
 * Only while both read signed in, so a card that must say signed out, and a login that still
 * works beside one that doesn't, stay on screen. The limit mover's log names it by the same
 * rule (`shown_label` in `src-tauri/src/limit_move.rs`). */
export function savedTwin<T extends Linkable>(a: Linkable, list: T[]): T | undefined {
  const signedIn = (x: Linkable) => x.logged_in && x.sign_in !== "out";
  return a.same_login_as && signedIn(a) ? list.find((x) => x.mac_login && signedIn(x)) : undefined;
}

/** This Mac's own Claude login, shown as the saved account it is signed in to ([`savedTwin`]). */
export function shownAsSaved(a: Linkable, list: Linkable[]): boolean {
  return savedTwin(a, list) !== undefined;
}

/** One choice in Add agent's account picker. */
export interface AccountChoice {
  id: string;
  text: string;
  /** Why it can't be chosen now, or null. */
  disabled: string | null;
}

/** The most-used live window of an account, in percent; null when nothing current is known. */
export function usedPercent(a: PickableAccount, nowSec: number): number | null {
  const live = (a.meter?.windows ?? []).filter((w) => w.resets_at > nowSec);
  return live.length ? Math.max(...live.map((w) => w.used_percent)) : null;
}

/** Which saved Codex accounts a project's swarm can run agents on (agents.rs). */
export interface CodexAccounts {
  supported: boolean;
  /** Accounts saved where Codex's daemon can't run: they need a fresh sign-in. */
  sign_in_again: string[];
}

/** The accounts a `backend` cook can be hired on: this Mac's login first, then the saved ones.
 * `codex` is unknown until the project's swarm has been asked, and offers no saved Codex account.
 * With `onNode`, this Mac's login can't be picked while it is signed out, says its email, and is its
 * saved account's id where it is signed in to one: the agent keeps that account if the login changes. */
export function accountChoices(accounts: PickableAccount[], backend: HireBackend, nowSec: number, codex?: CodexAccounts, onNode = false): AccountChoice[] {
  const mine = accounts.filter((a) => a.provider === backend);
  const own = mine.find((a) => !a.dir);
  const usage = (a: PickableAccount) => {
    const used = usedPercent(a, nowSec);
    return used === null ? "" : ` · ${Math.round(used)}% used`;
  };
  const who = (a: PickableAccount) => (a.email && a.email !== a.label ? ` (${a.email})` : "");
  // This Mac's own login on a saved account is one choice under that account's name, as
  // Settings shows one card. It keeps this Mac's login, the folder its agents already run in,
  // and its usage, which Accounts gives both names alike.
  const twin = own ? savedTwin(own, mine) : undefined;
  const ownText = twin ? `${twin.label}${who(twin)}` : own ? `${own.label}${onNode ? who(own) : ""}` : `This Mac's ${backend === "claude" ? "Claude" : "Codex"} login`;
  const choices: AccountChoice[] = [{ id: (onNode ? twin?.id : undefined) ?? own?.id ?? `${backend}-default`, text: `${ownText}${own ? usage(own) : ""}`, disabled: onNode && own && own.sign_in !== "unchecked" && (!own.logged_in || own.sign_in === "out") ? "signed out" : null }];
  for (const a of mine) {
    if (!a.dir || a === twin) continue;
    // A check that couldn't run says nothing about the account, so it stays the person's to pick.
    const unchecked = a.sign_in === "unchecked";
    const disabled = !a.logged_in && !unchecked
      ? "signed out"
      : backend === "codex" && !codex?.supported
        ? "not yet usable by agents"
        : backend === "codex" && codex?.sign_in_again.includes(a.id)
          ? "sign in to it again to use it"
          : null;
    choices.push({ id: a.id, text: `${a.label}${who(a)}${unchecked ? " · couldn't check sign-in" : usage(a)}`, disabled });
  }
  return choices;
}

/** How much one agent with work weighs against an account's usage, in percentage points. */
export const BUSY_AGENT_POINTS = 10;

/** Agents with work in progress or queued, counted by the account they run on: the saved
 * account they were hired on, else this Mac's login for their kind (`claude-default`). Give it
 * this Mac's kitchens only: a remote kitchen's agents use that machine's logins. Projects that
 * share a kitchen list the same agents, and only the project that hired one knows its account,
 * so each agent of a kitchen counts once, on the account any copy names. */
export function busyByAccount(kitchens: { kitchen_id: string; agents: Pick<AgentState, "name" | "state" | "active" | "queued" | "backend" | "account">[] }[]): Record<string, number> {
  const agents = new Map<string, { busy: boolean; account: string; backend: string }>();
  for (const k of kitchens) {
    for (const a of k.agents) {
      const key = `${k.kitchen_id}/${a.name}`;
      const seen = agents.get(key);
      agents.set(key, {
        busy: (seen?.busy ?? false) || hasWork(a),
        account: seen?.account || a.account || "",
        backend: seen?.backend || a.backend || "claude",
      });
    }
  }
  const busy: Record<string, number> = {};
  for (const a of agents.values()) {
    if (!a.busy) continue;
    const id = a.account || `${a.backend}-default`;
    busy[id] = (busy[id] ?? 0) + 1;
  }
  return busy;
}

/** The choice to start on: this Mac's login, unless a usable saved account has more headroom,
 * counting usage (none read yet counts as empty) plus `BUSY_AGENT_POINTS` for each agent with
 * work on it (`busy`). A tie keeps this Mac's login. A person still confirms it with Add. */
export function preselect(choices: AccountChoice[], accounts: PickableAccount[], nowSec: number, busy: Record<string, number> = {}): string {
  const used = (id: string) => {
    const a = accounts.find((x) => x.id === id);
    // An account whose sign-in couldn't be checked is the person's to pick. One with no reading
    // yet counts as empty, as the limit mover counts it: only an agent's reply reads a login.
    if (!a || a.sign_in === "unchecked") return null;
    const u = usedPercent(a, nowSec) ?? 0;
    // This Mac's login offered as its saved account carries that account's agents too.
    const twin = savedTwin(a, accounts.filter((x) => x !== a && x.provider === a.provider));
    const agents = (busy[id] ?? 0) + (twin ? (busy[twin.id] ?? 0) : 0);
    return u + agents * BUSY_AGENT_POINTS;
  };
  let best = choices[0].id;
  let least = choices[0].disabled ? Infinity : used(best);
  if (least === null) return best;
  for (const c of choices.slice(1)) {
    const u = used(c.id);
    if (!c.disabled && u !== null && u < least) [best, least] = [c.id, u];
  }
  return best;
}

/** The words for a sign-in made to start the person's own agent, which a press on Start does. */
export function ownSigninText(s: Signin): string {
  return s.state === "saved" ? `Saved ${s.account.label}. Press Start on this Mac to start your agent.` : signinText(s);
}

/** The words for a sign-in in progress. `codexUsable`: agents can run on a saved Codex account. */
export function signinText(s: Signin, codexUsable = false): string {
  const name = (p: HireBackend) => (p === "claude" ? "Claude" : "ChatGPT");
  switch (s.state) {
    case "idle":
      return "";
    case "starting":
      return `Starting the ${name(s.provider)} sign-in…`;
    case "open":
      return s.provider === "claude"
        ? "Sign in with the Claude account this agent should use. Open opens your default browser; to use another browser or profile, copy the link and paste it there. Yoke continues by itself once you approve."
        : "Open the link, sign in with the ChatGPT account this agent should use, and enter the code below. To use another browser or profile, copy the link and paste it there.";
    case "needs_name":
      return "Signed in. Name this account, for example its email, so you can tell it apart later.";
    case "saved":
      return s.account.provider === "codex" && !codexUsable
        ? `Saved ${s.account.label}. Swarms use this Mac's Codex login for now, so agents can use ${s.account.label} once multiple Codex accounts are supported.`
        : `Saved ${s.account.label}. New agents can use it from now on.`;
    case "saved_there":
      return `Signed in on ${s.host}. It now has ${s.logins} Claude logins its agents can start on.`;
    case "failed":
      return s.message;
  }
}
