// A project's audit log as the window shows it: one row per entry, newest first, in words.
// The entries come from src-tauri/src/audit.rs.
import type { ArciLetter } from "./arciLogic";
import { spelled } from "./spelledName";

export type Approval =
  | { mode: "not_required" }
  | { mode: "yolo"; by: string }
  | { mode: "rule"; by: string; rule: string }
  | { mode: "approved_by"; name: string }
  | { mode: "denied_by"; name: string }
  | { mode: "withdrawn_by"; name: string }
  | { mode: "pending" };

export type Credential = "subscription" | "api_key" | "seat" | "unknown";

export interface AuditEntry {
  id: string;
  at: number;
  project: string;
  workspace?: string;
  kind: string;
  action: string;
  actor: { name: string; kind: string; id?: string };
  agent?: string;
  agent_owner?: { name: string; user_id?: string };
  accountable?: string;
  requester?: string;
  approval?: Approval;
  credential: Credential;
  link?: string;
  input?: string;
  output?: string;
  retention: string;
  prev: string;
}

export interface AuditLog {
  entries: AuditEntry[];
  broken_at: number | null;
}

/** The log as the host's window reads it: `host_only` holds the ids of the entries about a message
 *  only the host sees, or is null when Yoke couldn't tell which those are. */
export interface HostAuditLog extends AuditLog {
  host_only: string[] | null;
}

/** A stretch of an entry's words. `agents`: it may name agents; otherwise it is a person's name or
 *  plain words, even when an agent is called the same. `letter`: the role of whoever is named next,
 *  which the window draws as its square in place of `text`. */
export interface Run { text: string; agents: boolean; letter?: ArciLetter }

export interface AuditRow {
  id: string;
  at: number;
  action: string;
  /** `action` and `who`, split where they may name agents. */
  actionRuns: Run[];
  whoRuns: Run[];
  /** Who acted, whose agent, who asked and who is Accountable, as far as known. */
  who: string;
  /** The approval in force and the kind of login, as far as known. */
  terms: string;
  /** What it links to, such as "message 01J…". */
  link: string;
  /** Where it happened, as the end of `action`'s sentence: " in Dragon Swarm", or "". */
  place: string;
  /** It names an agent that isn't this project's own: another project's, or one an Owner offered. */
  elsewhere: boolean;
  /** Whose agent it names isn't recorded: it may be another project's. */
  unsure: boolean;
  /** The message it is about, when it is about one. */
  message: AuditMessage | null;
  /** That message has words to show: an interruption is a line in the chat, with none. */
  words: boolean;
  /** An agent wrote those words. */
  byAgent: boolean;
}

/** A message an entry is about. `agents`: one agent's to another, which the chat doesn't show.
 *  `posted`: written unasked, so always in General. */
export interface AuditMessage { id: string; agents?: true; posted?: true }

/** The message a link names: a reaction's is the one it is on. */
export function linkedMessage(link: string | undefined): AuditMessage | null {
  const [kind, id = "", on = ""] = (link ?? "").split(":");
  const [source, target = ""] = kind === "reaction" ? on.split("|") : [kind, id];
  if (!target) return null;
  if (source === "agent") return { id: target, agents: true };
  if (source === "posted") return { id: target, posted: true };
  return ["message", "reply", "bot"].includes(source) ? { id: target } : null;
}

/** The kinds of entry that end in the project they went to. */
const PLACED = ["message", "notice", "steer", "interrupt"];

/** What happened, apart from the place it ends in: a message's entry ends in the id of the project
 *  it went to, which says nothing in that project's own log and otherwise stands for its name. */
function placed(e: AuditEntry, projectName: (id: string) => string | undefined): Pick<AuditRow, "action" | "place" | "elsewhere"> {
  const to = PLACED.includes(e.kind) ? / in ([0-9A-Za-z]+)$/.exec(e.action) : null;
  if (!to) return { action: e.action, place: "", elsewhere: false };
  const action = e.action.slice(0, to.index);
  if (to[1] === e.project) return { action, place: "", elsewhere: false };
  const name = projectName(to[1]);
  if (name) return { action, place: ` in ${name}`, elsewhere: true };
  // A project's id with no project behind it any more; anything else is words, kept as written.
  if (/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(to[1])) return { action, place: " in another project", elsewhere: true };
  return { action, place: to[0], elsewhere: false };
}

/** An Owner's own agent joining, which runs on their Mac: the ask, the host's answer, or its arrival. */
const offers = (e: AuditEntry) => !!e.agent && (e.action.includes(` their agent ${e.agent} join`) || e.action.includes(` their own agent ${e.agent},`));

/** `action` split at the names of the people it is about. A person and an agent called the same
 *  both stay text, since the sentence can't say which is which; `who` still names the agent. */
function actionRuns(e: AuditEntry, action: string): Run[] {
  const byAgent = e.actor.kind === "agent";
  // An agent that wrote or asked is its own requester; one that a message was let through to isn't.
  const people = new Set([byAgent ? "" : e.actor.name, byAgent && e.kind !== "approval" ? "" : e.requester ?? ""].filter(Boolean));
  if (!people.size) return [{ text: action, agents: true }];
  // Longest first, so a person Iris isn't found inside the agent Iris-2.
  const names = [...new Set([...people, ...(e.agent ? [e.agent] : [])])].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(${names.map((n) => n.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("|")})(?![\\p{L}\\p{N}])`, "u");
  const runs: Run[] = [];
  for (const part of action.split(pattern)) {
    const agents = !people.has(part);
    const text = agents ? part : spelled(part);
    const last = runs.at(-1);
    if (last?.agents === agents) last.text += text;
    else if (text) runs.push({ text, agents });
  }
  return runs;
}

/** A new agent being added: the ask, the host's answer, or its withdrawal. */
const adds = (e: AuditEntry) => !!e.agent && [` to add ${e.agent}`, ` adding ${e.agent} for `].some((s) => e.action.includes(s));

/** The kinds of entry in which a person asks `agent` for work, or answers such an ask. */
const ASKS = ["message", "steer", "interrupt", "request", "approval", "denial", "withdrawal"];

/** The role an entry records for an agent it names besides whoever acted: Responsible for what it
 *  was asked, or Informed of what Yoke told it. None for one it is only about, such as one that is
 *  joining (`joining`) or stopped at a prompt. No one is Consulted: the log keeps that an agent
 *  wrote to another, not whether it was to consult it. */
function roleOf(e: AuditEntry, joining: boolean): ArciLetter | undefined {
  // Yoke's line for the host alone names no agent, which the log keeps as the Concierge.
  if (e.kind === "notice") return e.agent === "Concierge" ? undefined : "I";
  return e.actor.kind === "person" && ASKS.includes(e.kind) && !joining ? "R" : undefined;
}

/** Who acted, whose agent, who asked and who is Accountable. */
function whoRuns(e: AuditEntry, joining: boolean): Run[] {
  const words = (text: string, letter?: ArciLetter): Run => ({ text, agents: false, ...(letter ? { letter } : {}) });
  const owner = spelled(e.agent_owner?.name ?? "");
  const parts: Run[][] = [];
  // An agent's prompt that left its screen is entered as its own, though someone else answered it.
  const acted = e.actor.kind === "agent" && !(e.kind === "prompt" && e.actor.name === e.agent);
  if (e.actor.name) parts.push([words("By "), ...(acted ? [words("", "R")] : []), { text: spelled(e.actor.name), agents: e.actor.kind === "agent" }]);
  if (e.agent && (e.agent !== e.actor.name || e.actor.kind !== "agent")) parts.push([words("Agent ", roleOf(e, joining)), { text: e.agent, agents: true }, ...(owner ? [words(` (${owner}'s agent)`)] : [])]);
  else if (e.agent && owner) parts.push([words(`${owner}'s agent`)]);
  if (e.requester && e.requester !== e.actor.name) parts.push([words(`Asked by ${spelled(e.requester)}`)]);
  if (e.accountable) parts.push([words("Accountable: ", "A"), words(spelled(e.accountable))]);
  return parts.flatMap((p, i) => (i ? [words(" · "), ...p] : p));
}

export function approvalText(a: Approval | undefined): string {
  if (!a) return "";
  switch (a.mode) {
    case "not_required": return "No approval needed";
    case "yolo": return `Approved automatically: YOLO, turned on by ${spelled(a.by)}`;
    case "rule": return `Approved automatically by ${spelled(a.by)}'s rule: ${a.rule}`;
    case "approved_by": return `Approved by ${spelled(a.name)}`;
    case "denied_by": return `Denied by ${spelled(a.name)}`;
    case "withdrawn_by": return `Withdrawn by ${spelled(a.name)}`;
    case "pending": return "Waiting for approval";
  }
}

const CREDENTIAL: Record<Credential, string> = {
  subscription: "Personal subscription",
  api_key: "API key",
  seat: "Seat",
  unknown: "",
};

export function linkText(link: string | undefined): string {
  if (!link) return "";
  const [kind, ...rest] = link.split(":");
  const id = rest.join(":");
  // A task or epic goes by the name people see, not the tracker's own prefix.
  if (kind === "task" || kind === "epic") return `${kind}-${id.slice(id.lastIndexOf("-") + 1)}`;
  const word = { message: "Message", agent: "Agent message", posted: "Post", bot: "Bot line", reaction: "Reaction" }[kind] ?? kind;
  return `${word} ${id}`;
}

/** An entry's time in milliseconds. Yoke once wrote some entries' times in seconds, and the log's
 *  lines can't be changed: a number this small is 1973 or earlier in milliseconds. */
const inMs = (at: number) => (at < 1e11 ? at * 1000 : at);

export function auditRows(log: AuditLog, projectName: (id: string) => string | undefined = () => undefined): AuditRow[] {
  // A reply names an agent of the project its message went to.
  const sent = new Map(log.entries.filter((e) => e.kind === "message" || e.kind === "notice").map((e) => [e.link, placed(e, projectName).elsewhere]));
  // A withdrawn offer doesn't say it was one; it links to what the ask did.
  const offered = new Set(log.entries.filter((e) => e.link && offers(e)).map((e) => e.link));
  const added = new Set(log.entries.filter((e) => e.link && adds(e)).map((e) => e.link));
  return log.entries.map((e) => {
    const by = whoRuns(e, offers(e) || adds(e) || offered.has(e.link) || added.has(e.link));
    const who = by.map((r) => r.text).join("");
    const terms = [approvalText(e.approval), CREDENTIAL[e.credential] ?? ""].filter(Boolean).join(" · ");
    const message = linkedMessage(e.link);
    const byAgent = !!message && (!!message.agents || !!message.posted || e.kind === "reply" || (e.kind === "bot" && e.actor.kind === "agent") || /^reaction:[^:]*:reply\|/.test(e.link ?? ""));
    const at = placed(e, projectName);
    const runs = actionRuns(e, at.action);
    const elsewhere = at.elsewhere || (e.kind === "reply" && sent.get(e.link) === true) || offers(e) || offered.has(e.link);
    // Older steers and interruptions, and agents' own chat, keep only the agent's name.
    const unsure = !!message?.agents || (e.kind === "reply" ? !sent.has(e.link) : ["steer", "interrupt"].includes(e.kind) && at.action === e.action);
    return { id: e.id, at: inMs(e.at), ...at, action: runs.map((r) => r.text).join(""), actionRuns: runs, whoRuns: by, elsewhere, unsure, who, terms, link: linkText(e.link), message, words: !!message && e.kind !== "interrupt", byAgent };
  }).reverse();
}

/** A name as Markdown shows it, whatever characters it holds. */
const plain = (text: string) => text.replace(/[\\`*_[\]<>#|~]/g, "\\$&").replace(/\s+/g, " ");

/** The log as a Markdown file, newest first: `rows` of it, with the channel each one's message is
 *  in. It holds what the window shows, so never a message's words. */
export function auditMarkdown(project: string, log: AuditLog, rows: AuditRow[], channel: (r: AuditRow) => string, now: number): string {
  const time = (at: number) => new Date(at).toLocaleString();
  const broken = brokenText(log);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return [
    `# Audit log for ${plain(project)}`,
    `Saved ${time(now)}${zone ? ` (${zone})` : ""}. ${rows.length} ${rows.length === 1 ? "entry" : "entries"}, newest first.`,
    ...(broken ? [`**${broken}**`] : []),
    rows.map((r) => {
      const more = [r.who, r.terms, channel(r), r.link].filter(Boolean).map(plain).join(" · ");
      return `- ${time(r.at)}: **${plain(r.action + r.place)}**${more ? `\n  ${more}` : ""}`;
    }).join("\n"),
  ].join("\n\n") + "\n";
}

/** The id of a link to the log itself, which no entry has (WHOLE_LOG in item_shares.rs). */
export const WHOLE_LOG = "log";
/** The most bytes of entries a link to the log holds. The Mac seals at most 190,000 (MAX_PLAIN in
 *  room.rs), which the project's name and what redaction adds have to fit in too. */
const SHARED_BYTES = 150_000;

/** Words for a link's page, which draws no backslash escapes. They would also split a key or an
 *  address, and the Mac would no longer find it to hide. Between `](` goes a word joiner, which shows
 *  nothing: a person picks their own name, so it mustn't draw as a link under words of their choosing. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").replace(/\](?=\()/g, "]\u2060").trim();

/** An entry as a link tells it. Its readers may be in none of the project's private channels and in
 *  no other project of the host's, so it names neither; `channel` gives the channels it may name. */
function sharedParts(r: AuditRow, channel: (r: AuditRow) => string): { action: string; about: string[] } {
  const elsewhere = r.elsewhere && r.place ? " in another project" : "";
  const message = r.message && !r.message.agents ? `msg-${r.message.id}` : "";
  return { action: oneLine(r.action + elsewhere), about: [r.who, r.terms, channel(r), message].filter(Boolean).map(oneLine) };
}

const zoned = (at: number) => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return new Date(at).toLocaleString() + (zone ? ` (${zone})` : "");
};

/** `log` without the entries only the host may see, for a link; null when it can't be told which those
 *  are. A break is counted among the entries left, so nothing shows that others were taken out. */
export function shareableLog(log: HostAuditLog): AuditLog | null {
  if (!log.host_only) return null;
  const hostOnly = new Set(log.host_only);
  const kept = (e: AuditEntry) => !hostOnly.has(e.id);
  return {
    entries: log.entries.filter(kept),
    broken_at: log.broken_at === null ? null : log.entries.slice(0, log.broken_at).filter(kept).length,
  };
}

/** One entry for a link: what the log records, never the words of the message it is about. */
export function sharedEntry(log: AuditLog, r: AuditRow, channel: (r: AuditRow) => string): { title: string; text: string } {
  const { action, about } = sharedParts(r, channel);
  const broken = brokenText(log);
  return { title: action, text: [`Audit log entry, ${zoned(r.at)}`, ...about, ...(broken ? [broken] : [])].join("\n\n") };
}

/** The log for a link, newest first, as read at `at`: as many entries as one holds, and how many
 *  that is of how many. */
export function sharedLog(log: AuditLog, rows: AuditRow[], channel: (r: AuditRow) => string, at: number, most = SHARED_BYTES): string {
  const bytes = new TextEncoder();
  const lines: string[] = [];
  let size = 0;
  for (const r of rows) {
    const { action, about } = sharedParts(r, channel);
    const line = `- **${new Date(r.at).toLocaleString()}** ${action}${about.length ? `\n  ${about.join(" · ")}` : ""}`;
    size += bytes.encode(JSON.stringify(line)).length;
    if (size > most) break;
    lines.push(line);
  }
  const all = rows.length === 1 ? "1 entry" : `${rows.length.toLocaleString()} entries`;
  const held = lines.length === rows.length ? `${all}, newest first.` : `The newest ${lines.length.toLocaleString()} of ${all}, newest first.`;
  const broken = brokenText(log);
  // Said in every log, so it doesn't tell whether this one had any.
  return [`As the log was on ${zoned(at)}. ${held} Entries about messages only the owner sees are never included.`, ...(broken ? [broken] : []), lines.join("\n")].join("\n\n");
}

/** The people an entry names, who may have left the project since: Hide sensitive data hides only
 *  the names it is given. An agent asks other agents in its own name, so that isn't one. */
export function peopleIn(e: AuditEntry): string[] {
  const a = e.approval;
  const by = !a ? "" : a.mode === "yolo" || a.mode === "rule" ? a.by : "name" in a ? a.name : "";
  const actor = e.actor.kind === "person" ? e.actor.name : "";
  const requester = e.requester === e.agent || (!actor && e.requester === e.actor.name) ? "" : e.requester;
  return [...new Set([actor, e.agent_owner?.name, requester, e.accountable, by].filter((n): n is string => !!n))];
}

/** What to say when the log doesn't check out, or null when it does. */
export function brokenText(log: AuditLog): string | null {
  if (log.broken_at === null) return null;
  const why = "a line was changed or removed after it was written, or cut short when Yoke stopped.";
  // A break past the last entry is a line that isn't one: cut short, or written over.
  if (log.broken_at >= log.entries.length) return `This log doesn't check out after its last entry: ${why}`;
  return `This log doesn't check out from entry ${log.broken_at + 1} of ${log.entries.length}: ${why}`;
}
