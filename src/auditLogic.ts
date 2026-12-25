// A project's audit log as the window shows it: one row per entry, newest first, in words.
// The entries come from src-tauri/src/audit.rs.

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

/** Part of a log, oldest first. `from`: how many older entries there are. `context`: the older ones
 *  about the same things as those in `entries`, which say what those mean. */
export interface AuditPage extends AuditLog { from: number; total: number; context: AuditEntry[] }

/** A page's rows, newest first. */
export function pageRows(page: AuditPage, projectName: (id: string) => string | undefined): AuditRow[] {
  return auditRows({ ...page, entries: [...page.context, ...page.entries] }, projectName).slice(0, page.entries.length);
}

export interface AuditRow {
  id: string;
  at: number;
  action: string;
  /** Who acted, whose agent, who asked and who is Accountable, as far as known. */
  who: string;
  /** The approval in force and the kind of login, as far as known. */
  terms: string;
  /** What it links to, such as "message 01J…". */
  link: string;
  /** Where it happened, as the end of `action`'s sentence: " in Dragon Swarm", or "". */
  place: string;
  /** It names an agent of another project. */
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

export function approvalText(a: Approval | undefined): string {
  if (!a) return "";
  switch (a.mode) {
    case "not_required": return "No approval needed";
    case "yolo": return `Approved automatically: YOLO, turned on by ${a.by}`;
    case "rule": return `Approved automatically by ${a.by}'s rule: ${a.rule}`;
    case "approved_by": return `Approved by ${a.name}`;
    case "denied_by": return `Denied by ${a.name}`;
    case "withdrawn_by": return `Withdrawn by ${a.name}`;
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
  // A task goes by the name people see, not the tracker's own prefix.
  if (kind === "task") return `task-${id.slice(id.lastIndexOf("-") + 1)}`;
  const word = { message: "Message", agent: "Agent message", posted: "Post", bot: "Bot line", reaction: "Reaction" }[kind] ?? kind;
  return `${word} ${id}`;
}

export function auditRows(log: AuditLog, projectName: (id: string) => string | undefined = () => undefined): AuditRow[] {
  // A reply names an agent of the project its message went to.
  const sent = new Map(log.entries.filter((e) => e.kind === "message" || e.kind === "notice").map((e) => [e.link, placed(e, projectName).elsewhere]));
  return log.entries.map((e) => {
    const agent = e.agent ? `${e.agent}${e.agent_owner?.name ? ` (${e.agent_owner.name}'s agent)` : ""}` : "";
    const who = [
      e.actor.name ? `By ${e.actor.name}` : "",
      !e.agent ? "" : e.agent !== e.actor.name ? `Agent ${agent}` : e.agent_owner?.name ? `${e.agent_owner.name}'s agent` : "",
      e.requester && e.requester !== e.actor.name ? `Asked by ${e.requester}` : "",
      e.accountable ? `Accountable: ${e.accountable}` : "",
    ].filter(Boolean).join(" · ");
    const terms = [approvalText(e.approval), CREDENTIAL[e.credential] ?? ""].filter(Boolean).join(" · ");
    const message = linkedMessage(e.link);
    const byAgent = !!message && (!!message.agents || !!message.posted || e.kind === "reply" || (e.kind === "bot" && e.actor.kind === "agent") || /^reaction:[^:]*:reply\|/.test(e.link ?? ""));
    const at = placed(e, projectName);
    const elsewhere = at.elsewhere || (e.kind === "reply" && sent.get(e.link) === true);
    // Older steers and interruptions, and agents' own chat, keep only the agent's name.
    const unsure = !!message?.agents || (e.kind === "reply" ? !sent.has(e.link) : ["steer", "interrupt"].includes(e.kind) && at.action === e.action);
    return { id: e.id, at: e.at, ...at, elsewhere, unsure, who, terms, link: linkText(e.link), message, words: !!message && e.kind !== "interrupt", byAgent };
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

/** What to say when the log doesn't check out, or null when it does. */
export function brokenText(log: AuditLog, total = log.entries.length): string | null {
  if (log.broken_at === null) return null;
  const why = "a line was changed or removed after it was written, or cut short when Yoke stopped.";
  // A break past the last entry is a line that isn't one: cut short, or written over.
  if (log.broken_at >= total) return `This log doesn't check out after its last entry: ${why}`;
  return `This log doesn't check out from entry ${log.broken_at + 1} of ${total}: ${why}`;
}
