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

export function auditRows(log: AuditLog): AuditRow[] {
  return log.entries.map((e) => {
    const agent = e.agent ? `${e.agent}${e.agent_owner?.name ? ` (${e.agent_owner.name}'s agent)` : ""}` : "";
    const who = [
      e.actor.name ? `By ${e.actor.name}` : "",
      !e.agent ? "" : e.agent !== e.actor.name ? `Agent ${agent}` : e.agent_owner?.name ? `${e.agent_owner.name}'s agent` : "",
      e.requester && e.requester !== e.actor.name ? `Asked by ${e.requester}` : "",
      e.accountable ? `Accountable: ${e.accountable}` : "",
    ].filter(Boolean).join(" · ");
    const terms = [approvalText(e.approval), CREDENTIAL[e.credential] ?? ""].filter(Boolean).join(" · ");
    return { id: e.id, at: e.at, action: e.action, who, terms, link: linkText(e.link) };
  }).reverse();
}

/** What to say when the log doesn't check out, or null when it does. */
export function brokenText(log: AuditLog): string | null {
  if (log.broken_at === null) return null;
  const why = "a line was changed or removed after it was written, or cut short when Yoke stopped.";
  // A break past the last entry is a line that isn't one: cut short, or written over.
  if (log.broken_at >= log.entries.length) return `This log doesn't check out after its last entry: ${why}`;
  return `This log doesn't check out from entry ${log.broken_at + 1} of ${log.entries.length}: ${why}`;
}
