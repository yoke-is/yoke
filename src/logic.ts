// Pure UI logic (no DOM, no Tauri) so it can be unit-tested.
import type { SharedMac } from "./memberMacsLogic";
import type { SharedOwnerAgent } from "./ownerAgentsLogic";
import type { Level } from "./agentAutonomyLogic";
import type { AgentOwner } from "./ownerLogic";
import { browserGuest } from "./platform";

export interface KitchenRef {
  host: string;
  name: string;
}

/** Whether `p` was made on this Mac without agents and nobody has started any for it: its people use
 *  it meanwhile (`KitchenRef::no_swarm` in src-tauri/src/store.rs). */
export const withoutAgents = (p: Pick<Project, "kitchen">): boolean => !!p.kitchen?.name?.startsWith("no-swarm:");

/** `withoutAgents` as anyone in the project sees it: the host from their own Mac, an invited person
 *  from what the host's Yoke says. A message that names no agent is then to the project's people. */
export const peopleOnly = (p: Project, st: unknown): boolean =>
  withoutAgents(p) || (!!st && typeof st === "object" && (st as KitchenStatus).without_agents === true);

export interface Project {
  storage?: import("./registryLogic").Registry["storage"];
  task_tracker?: "beads" | "linear" | "postgres";
  id: string;
  name: string;
  folder: string;
  kitchen: KitchenRef;
  /** What the human calls this project's chief of staff (e.g. "AD"). */
  chief?: string;
  /** The sidebar's second line; the kitchen's place when unset. */
  subtitle?: string;
  /** The human's choice to show it as a remote agent (true) or a project (false). */
  remote_agent?: boolean;
  /** Keep improving: tickets end with a retro, and an improver works its lessons. */
  improving?: boolean;
  /** In the web app: listed from the server but still kept on its creator's Mac, so it can't open here yet. */
  on_mac?: true;
}

export interface AgentState {
  name: string;
  role: string;
  state: string;
  active: string | null;
  /** In a room, the bead the host's ticket for `active` names; the ticket itself stays the host's. */
  task?: string;
  /** Seconds on the active ticket, when kitchen says. */
  active_seconds?: number | null;
  /** What runs it: "claude", "codex", … */
  backend?: string | null;
  /** Tickets waiting behind the active one. */
  queued?: number | null;
  /** The model and reasoning effort kitchen started it with; absent for the runtime's own. */
  model?: string | null;
  effort?: string | null;
  /** Why kitchen holds it, when it does. */
  blocked?: unknown;
  /** Why the agent's CLI stopped taking turns (a plan or spend limit, say), as kitchen reports it. */
  paused?: string | null;
  /** The human it belongs to, as Yoke recorded it; absent until known. */
  owner?: AgentOwner | null;
  /** The saved account Add agent hired it on; absent on its kitchen's usual login. */
  account?: string | null;
  /** A Claude agent's limits as another Mac last reported them; never sent to a guest. */
  limits?: { name: string; used_percent: number; resets_at: number }[];
  /** Its autonomy level, and whether that is the host's from Settings; absent for a guest. */
  autonomy?: { level: Level; inherited: boolean };
}

export interface KitchenStatus {
  kitchen_id: string;
  agents: AgentState[];
  /** They run, but Kitchen hands them no work until someone releases it. The host's window only. */
  awaiting_release?: true;
  /** In an invited person's copy: the Owners' agents the host approved, each under its person. */
  owner_agents?: SharedOwnerAgent[];
  /** The host's own Macs and, in an invited person's copy, everyone else's too. */
  macs?: SharedMac[];
  /** In an invited person's copy: the host's project has no agents of its own (`withoutAgents`).
   *  A host whose Yoke is older says nothing. */
  without_agents?: boolean;
}

export interface UiError {
  kind: string;
  message: string;
  /** With `agents_closed`, an invited person's status while the project's agents aren't running:
   *  Owners' own agents, which run on their Macs and so still show. */
  owner_agents?: SharedOwnerAgent[];
  /** With it too: everyone's Macs. */
  macs?: SharedMac[];
  /** Kitchen's own text, when `message` is Yoke's words for it (`kitchenWorded`): shown only under Details. */
  details?: string;
}

/** Whether `call` refused `e` because its project's swarm is still being prepared. A view that
 *  reads when it is drawn, as at launch, treats that as not read yet, never as a failure: the app
 *  draws again once the swarm is ready, and that draw reads again. */
export const refusedWhilePreparing = (e: unknown) => (e as UiError | null)?.kind === "preparing";

export interface NewProjectForm {
  name: string;
  folder: string;
  host: string;
  kitchen: string;
}

export const LOCAL = "local";

/** Problems that stop a project from being added; empty when it can be. A project on this Mac
 *  with no folder gets a new one under ~/Projects; another Mac's needs its folder named. */
export function validateNewProject(f: NewProjectForm): string[] {
  const errs: string[] = [];
  if (!f.name.trim()) errs.push("Give the project a name.");
  if (!f.folder.trim() && isRemote(f.host)) errs.push("Pick the project's folder.");
  if (f.folder.trim() && !f.folder.trim().startsWith("/")) errs.push("The folder must be an absolute path.");
  if (/\s/.test(f.host.trim())) errs.push("A Mac's address has no spaces.");
  return errs;
}

export function isRemote(host: string): boolean {
  const h = host.trim();
  return h !== "" && h !== LOCAL;
}

/** A Plow agent's home folder: …/Plow/agents/<name>. */
const PLOW_HOME = /\/Plow\/agents\/[^/]+\/?$/;

/**
 * Another Mac's agent, to talk to rather than a repo to work in: shown under
 * Remote in every agents panel, not in Projects. Only a remote project can be
 * one; unless the human chose, one whose folder is a Plow agent's home is.
 */
export function isRemoteAgent(p: Project): boolean {
  if (!isRemote(p.kitchen.host)) return false;
  return p.remote_agent ?? PLOW_HOME.test(p.folder);
}

/** What to call the Mac `p` is on: a Mac kept as one has the person's name for it. */
export function macName(p: Project): string {
  return isRemoteAgent(p) ? p.name : p.kitchen.host;
}

/** "yoke on this Mac" / "pool-house on imac" / "finding kitchen on imac". */
export function kitchenLabel(p: Project): string {
  const where = p.kitchen.host === LOCAL ? "this Mac" : p.kitchen.host;
  if (withoutAgents(p)) return `No agents on ${where}`;
  return p.kitchen.name ? `${p.kitchen.name} on ${where}` : `finding swarm on ${where}`;
}

/** "Hosted on this Mac" / "Hosted on imac" / "Hosted on yoke.is": where a project lives, the
 *  server's address for one on the server, else the Mac its swarm runs on. */
export function hostedOn(p: Project, server?: string | null): string {
  return `Hosted on ${server || (p.kitchen.host === LOCAL ? "this Mac" : p.kitchen.host)}`;
}

/** A project's name, and where its swarm runs when another project has the same name, so two
 *  of them can be told apart: "Yoke · yoke on this Mac". */
export function projectLabel(p: Project, all: readonly Project[]): string {
  return all.some((o) => o.id !== p.id && o.name === p.name) ? `${p.name} · ${kitchenLabel(p)}` : p.name;
}

/** The lead first, then its researchers (busy or idle, so each keeps its place under the lead),
 *  then busy agents, then the rest; by name within each, numbers in a name compared as numbers. */
export function orderAgents(agents: AgentState[]): AgentState[] {
  const rank = (a: AgentState) => (a.role === "sous" ? 0 : a.role === "researcher" ? 1 : a.state === "busy" ? 2 : 3);
  return [...agents].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export interface AgentRow {
  name: string;
  role: string;
  busy: boolean;
  /** What it's doing; empty when idle (idle is shown by styling, not words). */
  line: string;
}

export function agentRow(a: AgentState): AgentRow {
  const busy = a.state === "busy";
  return {
    name: a.name,
    // The sous is the project lead, named and labelled the Concierge.
    role: a.role === "sous" ? "concierge" : a.role,
    busy,
    line: busy ? (a.active ? `Working on ${a.active}` : "Working") : "",
  };
}

/** Tauri rejects with our UiError object, or a plain string for IPC failures. */
export function toUiError(e: unknown): UiError {
  if (e && typeof e === "object" && "message" in e) {
    const o = e as { kind?: unknown; message?: unknown; details?: unknown };
    return { kind: typeof o.kind === "string" ? o.kind : "failed", message: String(o.message), ...(typeof o.details === "string" ? { details: o.details } : {}) };
  }
  return { kind: "failed", message: String(e) };
}

/** Kinds whose message may be a tool's own text; every other kind is worded for the person. */
const RAW_KINDS = ["failed", "store", "parse", "missing_tool", "unconfirmed", "io", "terminal"];
/** Marks of a tool's text: the prefixes `BridgeError` prints, a tool's name, an OS or parser error. */
const TOOL_TEXT = /^(command failed|timed out|tool not found|unexpected output|not confirmed|can't reach [^ ]+):|\b(bd|ssh|gh|dolt|database|os error|line \d+)\b|failed \(-?\d+\)/i;

/** How Yoke's own file errors read when they end without a full stop: "Name the account". */
const YOKE_VOICE = /^[A-Z]|\b(can't|couldn't|isn't|won't|already|first|again|instead|must|needs|only|an alias is|is empty|uses this Mac's own)\b/;
/** ssh couldn't use this Mac's own key or setup, which the other Mac can't fix. */
export const SSH_KEY_PROBLEM = /load key\b|bad (?:owner|permissions)|unprotected private key file|are too open|sign_and_send_pubkey: signing failed|no such identity|identity file .+ not accessible/i;
/** The other Mac answered ssh and refused the login. */
export const SSH_LOGIN_REFUSED = /permission denied\s*\([a-z][a-z0-9@._-]*(?:,[a-z][a-z0-9@._-]*)*\)|permission denied, please try again|too many authentication failures|authentication failed/i;

/** Yoke's own sentence inside `e`, or null when its text is a tool's. */
function ownWords(e: UiError): string | null {
  if (!RAW_KINDS.includes(e.kind)) return /\((os error \d+|-\d+)\)/.test(e.message) ? null : e.message;
  // Adding a project words why its folder or swarm couldn't be made, then sends it as a failed command.
  // The folder's words can name the project, whose name can hold a tool's ("gh-tools").
  const folder = /^command failed: ((?:Couldn't make a folder for it|Every folder name for .+) in ~\/Projects.* Use an existing folder instead\.)$/.exec(e.message)?.[1];
  if (folder) return folder;
  const said = e.message.replace(/^settings: |^command failed: (?=Could not prepare this project's swarm\.)/, "");
  if (/\n/.test(said) || TOOL_TEXT.test(said)) return null;
  if (/[.!?]$/.test(said)) return said;
  return e.kind === "store" && YOKE_VOICE.test(said) ? `${said}.` : null;
}

/** What didn't answer (`from`), what to say when there are no better words (`failed`), and where the
 *  steps are for a Mac whose identity nobody has confirmed (`unconfirmed`), which a retry never fixes. */
export interface Refusal {
  from?: string;
  failed?: string;
  unconfirmed?: string;
}

/** Why something didn't happen, in plain words with the next step, usually after
 *  "Couldn't change task-x: ". Words Yoke wrote for the person are shown as they are; a tool's
 *  own text (a command name, "database is locked") never is. */
export function refusalWords(e: UiError, { from = "the task list", failed = `${from} didn't take it.`, unconfirmed = "The Agents panel in Chat shows how to fix that." }: Refusal = {}): string {
  if (e.kind === "timeout") return `${from} didn't answer in time. Try again in a moment.`;
  if (e.kind === "unreachable" && e.message.includes("couldn't confirm that the Mac answering")) return `Yoke couldn't confirm it's the right Mac. ${unconfirmed}`;
  if (e.kind === "unreachable" && SSH_KEY_PROBLEM.test(e.message)) return "this Mac's SSH key or settings couldn't be used. Check the files in ~/.ssh, then try again.";
  if (e.kind === "unreachable" && SSH_LOGIN_REFUSED.test(e.message)) return "the project's Mac refused the login. Check the account name, that this Mac's SSH key is authorized there, and that Remote Login allows that account (System Settings → General → Sharing), then try again.";
  if (e.kind === "unreachable") return `couldn't reach ${from}. Try again once it's reachable.`;
  const own = ownWords(e);
  if (own !== null) return own;
  if (/\b(locked|busy)\b/i.test(e.message)) return `${from} is busy with another change. Try again in a moment.`;
  return `${failed} Try again${browserGuest ? "" : ", and use Report a problem if it keeps happening"}.`;
}

/** Left-out text → when it was last logged: a screen that reads every few seconds logs it once a minute. */
const leftOut = new Map<string, number>();

/** `refusalWords` for a caught error; text it leaves out goes to the app's log through `call`. */
export function plainWords(call: (cmd: string, args: Record<string, unknown>) => Promise<unknown>, e: unknown, says?: Refusal): string {
  const raw = toUiError(e);
  // A browser's own error (TypeError, a module that didn't load) is never worded for the person.
  const words = refusalWords(e instanceof Error && e.name !== "Error" ? { kind: "failed", message: `${e.name}: ${e.message}`.replace(/[.!?]$/, "") } : raw, says);
  const said = raw.details ?? raw.message;
  if (!said.endsWith(words) && !`${said}.`.endsWith(words)) logLeftOut(call, raw.kind, said);
  return words;
}

/** Puts a tool's text the window doesn't show in the app's log, which Report a problem reads. */
export function logLeftOut(call: Parameters<typeof plainWords>[0], kind: string, said: string): void {
  const line = `the window left out: ${kind}: ${said}`;
  if (Date.now() - (leftOut.get(line) ?? 0) < 60_000) return;
  leftOut.set(line, Date.now());
  void (async () => call("log_ui", { line }))().catch(() => {});
}

/** `plainWords` as a sentence of its own, with no "Couldn't …: " before it. */
export function plainSentence(call: Parameters<typeof plainWords>[0], e: unknown, says?: Refusal): string {
  const words = plainWords(call, e, says);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function isUnreachable(e: UiError): boolean {
  return e.kind === "unreachable" || e.kind === "timeout";
}

/** Yoke asked for the change and can't tell whether it was made: never said to have failed, and
 *  what was there before isn't put back until a new read says so. */
export function isUnconfirmed(e: unknown): boolean {
  return toUiError(e).kind === "unconfirmed";
}

/** The error text without a leading "can't reach <host>:" the banner already says. */
export function problemDetail(host: string, message: string): string {
  const prefix = `can't reach ${host}:`;
  return message.toLowerCase().startsWith(prefix) ? message.slice(prefix.length).trim() : message;
}

/** Plain state of a project's beads setup, for screen and context alike. */
export function beadsLabel(folder: string, beads: boolean | UiError | undefined): string {
  if (beads === undefined) return "checking…";
  if (beads === true) return "set up";
  if (beads === false) return folder ? "not set up" : "no folder yet";
  return `can't check: ${beads.message}`;
}
