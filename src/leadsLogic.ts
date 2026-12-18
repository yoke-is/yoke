// The Leads view of the agents panel: the Concierge, one row per job turned on, and everyone
// else under Other agents. The backend (`src-tauri/src/rule_check.rs`) works out whether each
// job's rules hold; this only arranges the agents and words its row.
import { JOB_KEYS, JOB_NAMES, type JobKey, type JobsView } from "./jobsLogic";

export interface Break { bead: string; title: string; assignee: string }
export interface RuleStatus { id: string; verdict: "checked" | "not_checked" | "exception"; breaks: Break[] }
export interface JobStatus { version: number; rules: RuleStatus[]; blocked: number; to_review: number; flag?: string | null }
export type Statuses = Partial<Record<JobKey, JobStatus>>;

/** An open exception: the task, who has it, and the rule it breaks under its version. */
export interface Card extends Break { rule: string; version: number; text: string }

export interface Badge { tone: "red" | "amber" | "plain"; text: string }

export interface LeadsJob<A> {
  key: JobKey;
  name: string;
  /** The lead as the panel names it; null once it left the project, or before one was picked. */
  lead: string | null;
  workers: number;
  /** The lead's row, then the workers', as the project's agents have them. */
  members: A[];
  badge: Badge | null;
  /** What shows while the row is closed: a line that needs a person, else the newest flag. */
  line: string | null;
  urgent: boolean;
  cards: Card[];
}

export interface Leads<A> { concierge: A | null; jobs: LeadsJob<A>[]; others: A[]; othersLine: string | null }

interface Agent { name: string; role: string }

/** The jobs turned on, in the order the panel lists them. */
export const jobsOn = (v: JobsView): JobKey[] => JOB_KEYS.filter((k) => v.jobs[k]?.on);

/** The row's badge: refusals first, then exceptions to review, then whether every rule holds. */
export function badge(s: JobStatus | undefined): Badge | null {
  if (!s) return null;
  if (s.blocked > 0) return { tone: "red", text: `${s.blocked} blocked` };
  if (s.to_review > 0) return { tone: "amber", text: `${s.to_review} to review` };
  const all = s.rules.length > 0 && s.rules.every((r) => r.verdict === "checked");
  return { tone: "plain", text: all ? "Checked" : "Not checked" };
}

/**
 * Every agent in `agents` once: the Concierge, each job's lead and workers, then the rest.
 * `shown` names an agent as the panel does; `needs` is the line an agent shows because a person
 * must act (held, or its task needs them), empty when none.
 */
export function leads<A extends Agent>(agents: A[], v: JobsView, status: Statuses | null, shown: (a: A) => string, needs: (a: A) => string): Leads<A> {
  const same = (a: A, n: string) => a.name.toLowerCase() === n.toLowerCase();
  const concierge = agents.find((a) => a.role === "sous") ?? null;
  const placed = new Set<A>(concierge ? [concierge] : []);
  const jobs = jobsOn(v).map((key): LeadsJob<A> => {
    const job = v.jobs[key]!;
    const lead = job.lead ? agents.find((a) => a !== concierge && same(a, job.lead!)) : undefined;
    const workers = (job.workers ?? []).flatMap((w) => agents.filter((a) => a !== concierge && a !== lead && same(a, w)));
    // An agent listed twice, here or in an earlier job, shows once, where it first appears.
    const members = [...new Set([...(lead ? [lead] : []), ...workers])].filter((a) => !placed.has(a));
    members.forEach((a) => placed.add(a));
    const s = status?.[key];
    const cards = (s?.rules ?? []).flatMap((r) => {
      const text = job.rules?.find((x) => x.id === r.id)?.text ?? "";
      return r.breaks.map((b) => ({ ...b, rule: r.id, version: s!.version, text }));
    });
    const urgent = members.map(needs).find(Boolean) ?? "";
    return {
      key,
      name: JOB_NAMES[key],
      lead: lead ? shown(lead) : null,
      workers: members.filter((a) => a !== lead).length,
      members,
      badge: badge(s),
      line: urgent || s?.flag || null,
      urgent: !!urgent,
      cards,
    };
  });
  const others = agents.filter((a) => !placed.has(a));
  return { concierge, jobs, others, othersLine: others.map(needs).find(Boolean) ?? null };
}

/** "Vale · 2 workers", or "No lead · 1 worker". */
export function whoLine(j: Pick<LeadsJob<unknown>, "lead" | "workers">): string {
  return `${j.lead ?? "No lead"} · ${j.workers} worker${j.workers === 1 ? "" : "s"}`;
}

const KEY = "yoke.agents-view";

/** Whether the panel shows Leads (the default) or All agents for `project`, as last picked on this Mac. */
export function viewOf(project: string): "leads" | "all" {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return (saved as Record<string, unknown>)?.[project] === "all" ? "all" : "leads";
  } catch {
    return "leads";
  }
}

export function setViewOf(project: string, view: "leads" | "all") {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, string>;
    saved[project] = view;
    localStorage.setItem(KEY, JSON.stringify(saved));
  } catch { /* the choice holds until the page reloads */ }
}
