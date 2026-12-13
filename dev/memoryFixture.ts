// The Memory view's demo data: Hooli's Search team (a made-up company, as on yoke.is/features),
// shaped as the core returns Sparkle's moments. Times are relative to now.
import type { Moment } from "../src/memoryLogic";

export const HOOLI_BEADS = [
  { id: "srch-41", title: "Fresher search results", status: "open", issue_type: "epic" },
  { id: "srch-42", title: "Rank fresher pages first", status: "in_progress", issue_type: "task", parent: "srch-41", assignee: "ranker" },
  { id: "srch-43", title: "Tests for the freshness flag", status: "in_progress", issue_type: "task", parent: "srch-41", assignee: "tests" },
  { id: "srch-44", title: "Raise the crawl rate for news sites", status: "open", issue_type: "task", parent: "srch-41", labels: ["blocked"], assignee: "crawler" },
  { id: "srch-45", title: "Freshness flag, off by default", status: "closed", issue_type: "task", parent: "srch-41" },
  { id: "srch-50", title: "Typo-tolerant queries", status: "open", issue_type: "epic" },
  { id: "srch-52", title: "Suggest a spelling when a query has no results", status: "open", issue_type: "task", parent: "srch-50" },
];

const H = 3600_000;
const m = (id: string, hoursAgo: number, kind: string, who: string, title: string, text = title): Moment => {
  const agent = ["Concierge", "ranker", "tests", "crawler", "review"].includes(who);
  return { id, kind, title: `${who} · ${title}`, text, speaker: { key: `${agent ? "agent" : "person"}:${who}`, name: who }, at: Date.now() - hoursAgo * H, turn_ids: [`t-${id}`] };
};

export const hooliMoments = (): Moment[] => [
  m("m01", 27, "decision", "Marcus Webb", "Put fresher ranking behind a flag, off by default (srch-45)"),
  m("m02", 26.8, "request.do", "Concierge", "ranker changes the ranking in srch-42; tests writes srch-43"),
  m("m03", 26.5, "memory", "Lena Ortiz", "News pages go stale within hours; most other pages don't"),
  m("m04", 26, "work_item", "ranker", "Boost score by page age when fresh_first is on (srch-42)"),
  m("m05", 24, "request.do", "tests", "I'll cover the empty query in srch-43 too"),
  m("m06", 5, "memory", "Marcus Webb", "Infra can take up to 4x today's crawl rate"),
  m("m07", 4.8, "decision", "Marcus Webb", "Raise the crawl rate for 500 news sites first (srch-44)"),
  m("m08", 4.6, "decision", "Lena Ortiz", "Watch error rates for a day before the other 1,500 sites (srch-44)"),
  m("m09", 4.5, "request.do", "crawler", "Start srch-44 with 500 sites once an owner says go"),
  m("m10", 3, "question.open", "Dev Okafor", "Can ranker also boost pages people bookmarked?"),
  m("m11", 2.2, "decision", "Lena Ortiz", "Turn the freshness flag on for 5% of queries tonight (srch-42)"),
  m("m12", 2, "next_steps", "review", "Re-review srch-42 after the 5% rollout's first hour"),
  m("m13", 1, "memory", "Concierge", "At 5%, error rates stayed flat for the first hour"),
  m("m14", 0.5, "request.do", "Dev Okafor", "I'll draft the spelling suggestions for srch-52 this week"),
  m("m15", 0.3, "decision", "Dev Okafor", "Lunch order goes in at noon"),
];

/** Saved memories (bd remember), as the core lists them: highest priority first. */
export const SAVED_MEMORIES = [
  { key: "golden-rule-never-idle", text: "While anything is in the backlog or in progress, no agent is idle; idle agents pull the next ready task.", priority: 0 },
  { key: "crawl-rate-cap", text: "Infra caps the news crawl at 4x today's rate; srch-44 starts with 500 sites.", priority: 1 },
  { key: "deploys-no-approval", text: "Don't wait for approval on any deploy; deploy, verify, report.", priority: null },
];
