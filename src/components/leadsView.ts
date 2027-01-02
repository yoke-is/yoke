// The agents panel's Leads view: the Concierge, each job turned on as a row that opens to its
// open exceptions and its agents, then Other agents.
import { call, render, showNotice } from "../app";
import { agents } from "../agents";
import { agentName, heldForTurn, heldLine, notTakingTickets } from "../agentLogic";
import { atTip, leadAgents, waitingAgents } from "../agentPrompts";
import { chat } from "../chat";
import { beadLabel } from "../boardLogic";
import { button, h } from "../dom";
import { isOpen, setOpen } from "../agentOpen";
import { isGuestIn } from "../role";
import { readJobs, type JobsView } from "../jobsLogic";
import { leads, setViewOf, viewOf, whoLine, type Card, type LeadsJob, type Statuses } from "../leadsLogic";
import type { AgentState, Project } from "../logic";
import { beadChip } from "./beadChip";
import { openProjectTask } from "./chatTaskPanel";
import { icon } from "./icons";
import { ChevronRight } from "lucide";

interface Read { jobs: JobsView; status: Statuses | null; at: number; accepted?: { job: string; rule: string; bead: string } }
const reads = new Map<string, Read>();
/** When each project's jobs were last asked for, whether or not the answer came. */
const tried = new Map<string, number>();
/** Reads in flight, and whether another was asked for meanwhile (after an Accept, say). */
const reading = new Map<string, boolean>();
const READ_MS = 60_000;

/** Read the project's jobs and whether their rules hold; on demand, never on a timer. */
export async function readLeads(project: string) {
  if (reading.has(project)) {
    reading.set(project, true);
    return;
  }
  reading.set(project, false);
  tried.set(project, Date.now());
  try {
    const [jobs, status] = await Promise.all([call("jobs_list", { id: project }), call<Statuses | null>("jobs_status", { id: project }).catch(() => null)]);
    reads.set(project, { ...reads.get(project), jobs: readJobs(jobs), status: status ?? null, at: Date.now() });
    render();
  } catch {
    // Without the jobs the panel lists the agents as it always has, and asks again in a minute.
  } finally {
    const again = reading.get(project);
    reading.delete(project);
    if (again) await readLeads(project);
  }
}

/** The project's jobs as last read, asking again when the last ask was a minute ago. */
function jobsOf(project: string): Read | undefined {
  if (Date.now() - (tried.get(project) ?? 0) >= READ_MS) void readLeads(project);
  return reads.get(project);
}

const label = (project: string, id: string) => beadLabel(id, chat.beadMarks.get(project)?.get(id)?.epic ?? false);

// The Board assigns under the name the panel shows, so a task is the agent's under either name.
const needsOf = (p: Project, shown: (a: AgentState) => string) => (a: AgentState): string => {
  // An agent held only at an optional tip, or until its turn ends, waits, but not on the person, stopped
  // or not; one not taking tickets needs them either way.
  const tillTurnEnds = a.state !== "exited" && heldForTurn(a);
  if (tillTurnEnds && waitingAgents(p).includes(a.name)) return "Waits on your answer";
  const waits = tillTurnEnds || (atTip(p, a.name) && !notTakingTickets(a));
  const held = waits ? "" : heldLine(a, false, leadAgents(p).includes(a.name));
  if (held) return held;
  const owners = chat.beadOwners.get(p.id);
  const names = new Set([a.name, shown(a)].map((n) => n.toLowerCase()));
  const mine = [...(chat.beadNeedsYou.get(p.id) ?? [])].find((id) => names.has(owners?.get(id)?.toLowerCase() ?? ""));
  return mine ? `${label(p.id, mine)} needs you` : "";
};

/**
 * The panel's list, by job when a job is on; null to list the agents as before. `row` draws one
 * agent's row, `everyone` the All agents list, and `macs` the person's other Macs, which Leads
 * shows last.
 */
export function leadsList(p: Project, list: AgentState[], row: (a: AgentState) => HTMLElement, everyone: () => HTMLElement, macs: () => HTMLElement[]): HTMLElement | null {
  const r = jobsOf(p.id);
  if (!r || !Object.values(r.jobs.jobs).some((j) => j?.on)) return null;
  const view = viewOf(p.id);
  const pick = (v: "leads" | "all") => button(v === "leads" ? "Leads" : "All agents", () => {
    setViewOf(p.id, v);
    if (v === "leads") void readLeads(p.id);
    render();
  }, view === v ? "seg on" : "seg");
  const control = h("div", { class: "agents-view", role: "group", "aria-label": "Show agents" }, pick("leads"), pick("all"));
  if (view === "all") return h("div", {}, control, everyone());
  const shown = (a: AgentState) => agentName(p, a, agents.aliases[p.id]);
  const l = leads(list, r.jobs, r.status, shown, needsOf(p, shown));
  const ul = h("ul", { class: "agents leads" });
  if (l.concierge) ul.append(row(l.concierge));
  for (const j of l.jobs) ul.append(jobRow(p, j, row, r));
  if (l.others.length) {
    ul.append(group(p, "others", h("span", { class: "job-name" }, "Other agents"), null, l.othersLine, !!l.othersLine, () => l.others.map(row)));
  }
  ul.append(...macs());
  return h("div", {}, control, ul);
}

function group(p: Project, key: string, title: HTMLElement, badge: HTMLElement | null, line: string | null, urgent: boolean, body: () => HTMLElement[], foot?: HTMLElement | null): HTMLElement {
  const open = isOpen(p.id, `job:${key}`);
  const caret = h("button", { type: "button", class: "caret", "aria-expanded": String(open) }, icon(ChevronRight, 14), title);
  caret.addEventListener("click", () => {
    setOpen(p.id, `job:${key}`, !open);
    render();
  });
  // A line that needs a person stays visible while the row is closed.
  const note = line ? h("p", { class: urgent ? "job-line urgent" : "job-line" }, line) : null;
  return h("li", { class: "job" }, h("div", { class: "job-head" }, caret, badge), note, foot ?? null, open ? h("ul", { class: "agents job-body" }, ...body()) : null);
}

function jobRow(p: Project, j: LeadsJob<AgentState>, row: (a: AgentState) => HTMLElement, r: Read): HTMLElement {
  const title = h("span", { class: "job-title" }, h("span", { class: "job-name" }, j.name), h("span", { class: "job-who" }, whoLine(j)));
  const badge = j.badge ? h("span", { class: `job-badge ${j.badge.tone}` }, j.badge.text) : null;
  const undo = r.accepted?.job === j.key ? acceptedNote(p, r) : null;
  return group(p, j.key, title, badge, j.line, j.urgent, () => [...j.cards.map((c) => card(p, j, c)), ...j.members.map(row)], undo);
}

function card(p: Project, j: LeadsJob<AgentState>, c: Card): HTMLElement {
  const open = button("Open ticket", () => openProjectTask(p.id, c.bead, null), "link");
  const ok = isGuestIn(p.id) ? null : button("Accept exception", () => void accept(p, j.key, c, false), "link");
  return h("li", { class: "job-card" },
    h("p", {}, beadChip(c.bead, p.id), " ", c.title),
    h("p", { class: "note" }, `${c.assignee} has it; rule v${c.version}: ${c.text}`),
    h("p", { class: "job-acts" }, open, ok));
}

function acceptedNote(p: Project, r: Read): HTMLElement {
  const a = r.accepted!;
  return h("p", { class: "note", role: "status" }, `Accepted the exception for ${label(p.id, a.bead)}. `,
    button("Undo", () => void accept(p, a.job, { bead: a.bead, rule: a.rule }, true), "link"));
}

async function accept(p: Project, job: string, c: Pick<Card, "bead" | "rule">, undo: boolean) {
  try {
    await call("jobs_accept", { id: p.id, job, rule: c.rule, bead: c.bead, undo });
    const r = reads.get(p.id);
    if (r) r.accepted = undo ? undefined : { job, rule: c.rule, bead: c.bead };
  } catch (e) {
    showNotice((e as { message?: string }).message ?? "Couldn't change that exception.");
  }
  await readLeads(p.id);
}
