// The Memory view's demo data: Hooli's Search team (a made-up company, as on yoke.is/features),
// shaped as the core returns Sparkle's moments. Times are relative to now.
import type { Moment, SavedMemory } from "../src/memoryLogic";
import type { ChatEvent } from "../src/thread";

export const HOOLI_BEADS = [
  { id: "srch-41", title: "Fresher search results", status: "open", issue_type: "epic" },
  { id: "srch-42", title: "Rank fresher pages first", status: "in_progress", issue_type: "task", parent: "srch-41", labels: ["risk:high", "size:M"], assignee: "ranker" },
  { id: "srch-43", title: "Tests for the freshness flag", status: "in_progress", issue_type: "task", parent: "srch-41", assignee: "tests", description: "Asked in Yoke msg 01M9MAJBPEPKKS6V7RJBGMYF48." },
  { id: "srch-44", title: "Raise the crawl rate for news sites", status: "open", issue_type: "task", parent: "srch-41", labels: ["blocked"], assignee: "crawler" },
  { id: "srch-45", title: "Freshness flag, off by default", status: "closed", issue_type: "task", parent: "srch-41" },
  { id: "srch-50", title: "Typo-tolerant queries", status: "open", issue_type: "epic" },
  { id: "srch-52", title: "Suggest a spelling when a query has no results", status: "open", issue_type: "task", parent: "srch-50" },
];

const H = 3600_000;
const AGENTS = ["Concierge", "ranker", "tests", "crawler", "review"];
/** A moment said by `who` in reply to `asker`'s message (the same person when a person said it;
 *  null for an agent writing unasked). Its message id is shared by the lines of one exchange. */
const m = (id: string, hoursAgo: number, kind: string, who: string, title: string, asker: string | null = who, message = `hooli-${id}`): Moment => {
  const agent = AGENTS.includes(who);
  return {
    id,
    kind,
    title: `${who} · ${title}`,
    text: title,
    speaker: { key: `${agent ? "agent" : "person"}:${who}`, name: who },
    at: Math.round(Date.now() / 60_000) * 60_000 - hoursAgo * H,
    turn_ids: [`t-${id}`],
    human: asker,
    message,
  };
};

export const hooliMoments = (): Moment[] => [
  m("m01", 27, "decision", "Marcus Webb", "Put fresher ranking behind a flag, off by default (srch-45)"),
  m("m02", 26.8, "request.do", "Concierge", "ranker changes the ranking in srch-42; tests writes srch-43", "Marcus Webb", "hooli-m01"),
  m("m03", 26.5, "memory", "Lena Ortiz", "News pages go stale within hours; most other pages don't"),
  m("m04", 26, "work_item", "ranker", "Boost score by page age when fresh_first is on (srch-42)", "Lena Ortiz", "hooli-m03"),
  m("m05", 24, "request.do", "tests", "I'll cover the empty query in srch-43 too", null, "hooli-m05"),
  m("m06", 5, "memory", "Marcus Webb", "Infra can take up to 4x today's crawl rate"),
  m("m07", 4.8, "decision", "Marcus Webb", "Raise the crawl rate for 500 news sites first (srch-44)"),
  m("m08", 4.6, "decision", "Lena Ortiz", "Watch error rates for a day before the other 1,500 sites (srch-44)"),
  m("m09", 4.5, "request.do", "crawler", "Start srch-44 with 500 sites once an owner says go", "Marcus Webb", "hooli-m07"),
  m("m10", 3, "question.open", "Dev Okafor", "Can ranker also boost pages people bookmarked?"),
  m("m11", 2.2, "decision", "Lena Ortiz", "Turn the freshness flag on for 5% of queries tonight (srch-42)"),
  m("m12", 2, "next_steps", "review", "Re-review srch-42 after the 5% rollout's first hour", "Lena Ortiz", "hooli-m11"),
  m("m13", 1, "memory", "Concierge", "At 5%, error rates stayed flat for the first hour", null, "hooli-m13"),
  m("m14", 0.5, "request.do", "Dev Okafor", "I'll draft the spelling suggestions for srch-52 this week"),
  m("m15", 0.3, "decision", "Dev Okafor", "Lunch order goes in at noon"),
  m("m16", 4.2, "gotcha", "Marcus Webb", "Crawler retries ignore the per-site rate limit"),
  m("m17", 1.5, "coding_rule", "Lena Ortiz", "Every ranking change ships behind a flag, off by default"),
];

/** Hooli's chat, as the thread the moments came from: each person's message, then the
 *  agents' answers to it; a line an agent wrote unasked is posted. */
export function hooliThread(project: string): ChatEvent[] {
  const events: ChatEvent[] = [];
  const asked = new Set<string>();
  for (const x of [...hooliMoments()].sort((a, b) => a.at - b.at)) {
    const who = x.speaker.name;
    const message = x.message!;
    if (x.speaker.key.startsWith("person:")) {
      events.push({ type: "sent", id: message, at: x.at, text: x.text, to: project, label: "Concierge", author: { name: who, role: "guest", id: who } } as ChatEvent);
      asked.add(message);
    } else if (asked.has(message)) {
      events.push({ type: "reply", id: message, at: x.at, file: `${x.id}.md`, seq: null, is_final: true, text: x.text } as ChatEvent);
    } else {
      events.push({ type: "posted", id: message, at: x.at, file: `${x.id}.md`, text: `**${who}:** ${x.text}` } as ChatEvent);
    }
  }
  return events;
}

/** Saved memories (bd remember), as the core lists them: highest priority first. */
export const SAVED_MEMORIES: SavedMemory[] = [
  { key: "prefer-small-rollouts", text: "Prefer small rollouts before enabling a ranking change for everyone.", priority: 1, said: { by: "Lena Ortiz", at: Date.now(), message: null } },
  { key: "prefer-fast-search", text: "Prefer a fast, spare search interface.", priority: 1, said: { by: "Dev Okafor", at: Date.now(), message: null } },
  { key: "prefer-plain-language", text: "Prefer plain language when explaining ranking changes.", priority: 1, said: { by: "Marcus Webb", at: Date.now(), message: null } },
  { key: "protect-query-privacy", text: "Keep raw search queries out of diagnostic logs.", priority: 1, said: { by: "Lena Ortiz", at: Date.now(), message: null } },
  { key: "test-before-rollout", text: "Run ranking checks before increasing traffic.", priority: 1, said: { by: "Marcus Webb", at: Date.now(), message: null } },
  { key: "golden-rule-never-idle", text: "While anything is in the backlog or in progress, no agent is idle; idle agents pull the next ready task.", priority: 0, said: { by: "DROdio", at: Date.UTC(2026, 11, 12, 18, 5), message: null } },
  { key: "crawl-rate-cap", text: "Infra caps the news crawl at 4x today's rate; srch-44 starts with 500 sites.", priority: 1, said: { by: "Marcus Webb", at: Math.round(Date.now() / 60_000) * 60_000 - 5 * H, message: "hooli-m06" } },
  { key: "deploys-no-approval", text: "Don't wait for approval on any deploy; deploy, verify, report.", priority: null, said: { by: "DROdio", at: Date.UTC(2026, 11, 12, 21, 40), message: null } },
];
