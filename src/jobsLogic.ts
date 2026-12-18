// A project's jobs as the Jobs dialog shows and edits them. The backend (`src-tauri/src/jobs.rs`)
// checks and keeps them; this only shapes them for the page.

export type JobKey = "marketing" | "engineering";
export const JOB_KEYS: JobKey[] = ["marketing", "engineering"];
export const JOB_NAMES: Record<JobKey, string> = { marketing: "Marketing", engineering: "Engineering" };

export interface Check { label: string; allowed: string[]; fallback: string }
export interface Rule { id: string; text: string; check?: Check; blocking?: boolean }
export interface Job { on: boolean; lead?: string; workers?: string[]; rules?: Rule[]; version: number }
export interface JobsView { jobs: Partial<Record<JobKey, Job>>; changes: Partial<Record<JobKey, number>> }

export const emptyJob = (): Job => ({ on: false, workers: [], rules: [], version: 0 });
export const emptyRule = (): Rule => ({ id: "", text: "" });

/** What came from the backend or the room, or an empty view for anything else. */
export function readJobs(v: unknown): JobsView {
  const o = v && typeof v === "object" ? (v as Partial<JobsView>) : {};
  const jobs = o.jobs && typeof o.jobs === "object" ? o.jobs : {};
  const changes = o.changes && typeof o.changes === "object" ? o.changes : {};
  return { jobs, changes };
}

/** Who may change the jobs: the host, or an Owner the host let in. Everyone else reads them. */
export const canEditJobs = (guest: boolean, admittedOwner: boolean) => !guest || admittedOwner;

/** The agents `job` can pick from: the project's own, not the Concierge, and not in another job. */
export function choices(agents: { name: string; role: string }[], v: JobsView, job: JobKey): string[] {
  const taken = new Set(
    JOB_KEYS.filter((k) => k !== job)
      .flatMap((k) => [v.jobs[k]?.lead, ...(v.jobs[k]?.workers ?? [])])
      .filter((n): n is string => !!n)
      .map((n) => n.toLowerCase()),
  );
  return agents.filter((a) => a.role !== "sous" && !taken.has(a.name.toLowerCase())).map((a) => a.name);
}

/** A "who may" field as typed: names or roles split on commas. */
export const splitNames = (text: string) => text.split(",").map((s) => s.trim()).filter(Boolean);

/** A rule as one line for someone who can't change it. */
export function ruleLine(r: Rule): string {
  if (!r.check) return r.text;
  const who = r.check.allowed.join(", ");
  return `${r.text} (${r.blocking ? "stops work" : "flagged"}: tasks labelled ${r.check.label}, only ${who})`;
}
