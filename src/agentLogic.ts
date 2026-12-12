// Pure logic for agent rows, the live view and the sidebar status light.
// No DOM, no Tauri.

import { buildBoard, columnOf, isEpic, type Bead } from "./boardLogic";
import type { AgentState, Project } from "./logic";

/** The sous's name everywhere in Yoke: what the human calls it, else "Concierge". */
export function conciergeName(p: Pick<Project, "chief">): string {
  return p.chief?.trim() || "Concierge";
}

/** An agent's shown name: the Concierge for the sous, else its Yoke name or kitchen name. */
export function agentName(p: Pick<Project, "chief">, a: { name: string; role?: string }, aliases: Record<string, string> | undefined): string {
  return a.role === "sous" ? conciergeName(p) : displayName(a.name, aliases);
}

/** One word for an agent's state: "working", "idle", "blocked", else kitchen's own word. */
export function stateWord(a: AgentState): string {
  const tone = agentTone(a);
  return tone === "ok" ? "working" : tone === "idle" ? "idle" : a.blocked ? "blocked" : a.state;
}

/** A ticket in progress or queued: retiring it now loses work. */
export function hasWork(a: Pick<AgentState, "state" | "active" | "queued">): boolean {
  return a.state === "busy" || !!a.active || (a.queued ?? 0) > 0;
}

/**
 * What Retire asks. An idle agent gets a plain question; one with work (a
 * ticket in progress or queued) is told what retiring it now loses.
 */
export function retireQuestion(name: string, a: Pick<AgentState, "state" | "active" | "queued">, tickets: Record<string, string> | undefined): string {
  if (!hasWork(a)) return `Retire ${name}? Kitchen clocks it out.`;
  const queued = a.queued ?? 0;
  const lost: string[] = [];
  if (a.active) lost.push(`its ticket in progress, “${tickets?.[a.active] || a.active}”, stops unfinished`);
  else if (a.state === "busy") lost.push("the work in progress stops unfinished");
  if (queued) lost.push(`${queued} queued ticket${queued === 1 ? "" : "s"} won't run`);
  lost.push("its working context ends");
  const list = lost.length > 2 ? `${lost.slice(0, -1).join("; ")}; and ${lost[lost.length - 1]}` : lost.join(" and ");
  return `Retire ${name} before it's done? ${list[0].toUpperCase()}${list.slice(1)}.`;
}

export type Tone = "ok" | "idle" | "blocked" | "problem";

/** Green working, gray idle, red blocked, orange for anything else kitchen reports (paused, gone). */
export function agentTone(a: Pick<AgentState, "state" | "blocked">): Tone {
  if (a.blocked) return "blocked";
  if (a.state === "busy") return "ok";
  return a.state === "idle" ? "idle" : "problem";
}

export type KindKey = "claude" | "codex" | "gemini" | "antigravity" | "grok";

export interface Kind {
  key: KindKey;
  label: string;
}

const KINDS: Record<KindKey, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini",
  antigravity: "Antigravity",
  grok: "Grok",
};

/** What runs an agent, from kitchen's `backend`; null when unknown. */
export function kindOf(backend: string | null | undefined): Kind | null {
  const b = (backend ?? "").trim().toLowerCase();
  const key = (Object.keys(KINDS) as KindKey[]).find((k) => b === k || b.startsWith(`${k}-`) || b.startsWith(`${k} `));
  return key ? { key, label: KINDS[key] } : null;
}

/** The name the human gave a cook in Yoke, else its kitchen name. */
export function displayName(cook: string, aliases: Record<string, string> | undefined): string {
  return aliases?.[cook]?.trim() || cook;
}

/** "Working on <ticket's first line>" (the ticket id until that's known); empty when idle. */
export function workingLine(a: AgentState, tickets: Record<string, string> | undefined): string {
  if (a.state !== "busy") return "";
  if (!a.active) return "Working";
  return `Working on ${tickets?.[a.active] || a.active}`;
}

/** Busy agents' ticket ids that have no summary yet. */
export function unknownTickets(agents: AgentState[], tickets: Record<string, string> | undefined): string[] {
  return agents.filter((a) => a.state === "busy" && a.active && !tickets?.[a.active]).map((a) => a.active!);
}

/** "under a minute" · "4 min" · "1 h 5 min". */
export function duration(seconds: number): string {
  const m = Math.floor(Math.max(0, seconds) / 60);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

export interface HeaderFacts {
  busy: boolean;
  /** Ticket summary (or id) when working. */
  ticket: string | null;
  /** Seconds on the ticket, when kitchen said. */
  seconds: number | null;
  lastReport: string | null;
}

/** The live view's one plain-English line: "Working on X · 4 min · last did Y". */
export function liveHeader(f: HeaderFacts): string {
  const parts: string[] = [];
  if (f.busy) {
    parts.push(f.ticket ? `Working on ${f.ticket}` : "Working");
    if (f.seconds !== null) parts.push(duration(f.seconds));
  } else parts.push("Waiting for work");
  if (f.lastReport) parts.push(`last did ${lowerFirst(f.lastReport)}`);
  return parts.join(" · ");
}

function lowerFirst(s: string): string {
  // Keep "I", acronyms and names as written.
  return /^[A-Z][a-z]/.test(s) && !/^I\b/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}

/** A status reading of seconds-on-ticket and when it was seen. */
export interface Clock {
  ticket: string | null;
  seconds: number;
  at: number;
}

/**
 * Seconds on the ticket now. A new reading (another ticket or another count,
 * from whichever refresh brought it) restarts the clock at `now`; the same
 * reading keeps counting from when it was first seen.
 */
export function tickClock(prev: Clock | null, ticket: string | null, seconds: number | null | undefined, now: number): Clock | null {
  if (typeof seconds !== "number") return null;
  if (prev && prev.ticket === ticket && prev.seconds === seconds) return prev;
  return { ticket, seconds, at: now };
}

export function clockSeconds(c: Clock, now: number): number {
  return c.seconds + (now - c.at) / 1000;
}

export interface Typed {
  sent: boolean;
  detail: string | null;
  kind: string | null;
}

export interface EnterOutcome {
  text: string;
  /** Offer Press Enter again. */
  retry: boolean;
}

/**
 * What to say, and whether to offer Press Enter, after an Enter failed (the one
 * after typing, or Press Enter's). A timeout may have landed, so offering
 * another would be blind; can't reach is worth a retry. Anything else is final:
 * kitchen refusing means the typed line isn't on screen, so Enter isn't safe.
 * Accepted risk: ssh exit 255 after the press ran can't be told apart from a
 * connect failure, so a retry may send a second Enter.
 */
export function enterFailed(kind: string | null, detail: string): EnterOutcome {
  if (kind === "timeout") return { text: `Enter may have gone through (${detail}). Check the screen.`, retry: false };
  if (kind === "unreachable") return { text: `Enter didn't go through (${detail}). Try again when it's back.`, retry: true };
  // Kitchen refusing --expect. Its exact wording is unverified: a whole-word
  // "expected", not "unexpected …" (a parse error) or an argument error (old kitchen).
  if (kind === "failed" && /\bexpected\b/i.test(detail) && !/argument/i.test(detail)) {
    return { text: "Enter wasn't pressed: the typed line isn't on the screen any more, so pressing Enter could hit something else. Check the screen.", retry: false };
  }
  return { text: `Enter didn't go through (${detail}).`, retry: false };
}

/** After the live view typed a line: nothing when sent, else `enterFailed`'s rule. */
export function typedOutcome(cook: string, t: Typed): EnterOutcome {
  if (t.sent) return { text: "", retry: false };
  const o = enterFailed(t.kind, t.detail ?? "no detail");
  return { text: `Typed into ${cook}. ${o.text}`, retry: o.retry };
}

/** Follow the bottom of the screen unless the reader scrolled up to read. */
export function shouldFollow(scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
  return scrollHeight - (scrollTop + clientHeight) < 24;
}

export type LightColor = "green" | "gray" | "orange" | "red";

export interface Light {
  color: LightColor;
  /** Plain words for the tooltip and context. */
  why: string;
}

const OVERRIDE = /^status:(red|orange|yellow|green|gray)$/;

/**
 * A project's light. Red: its kitchen can't be reached, or every in-progress
 * bead is blocked. Orange: an open bead of the top epic (any bead, when there
 * are no epics) is blocked. Green: work in progress; gray: none. A
 * `status:<color>` label on the top epic overrides what the beads say (yellow
 * reads as orange). Null when there is nothing to judge by.
 */
export function statusLight(beads: Bead[] | null, unreachable: string | null): Light | null {
  if (unreachable) return { color: "red", why: `Can't reach ${unreachable}` };
  if (!beads) return null;
  const byId = new Map(beads.map((b) => [b.id, b]));
  const top = buildBoard(beads, null).epics[0]?.epic ?? null;
  const set = top?.labels.map((l) => OVERRIDE.exec(l)?.[1]).find(Boolean);
  if (set) return { color: set === "yellow" ? "orange" : (set as LightColor), why: `Set by the Concierge on “${top!.title}”` };
  const blocked = (b: Bead) => columnOf(b, byId) === "blocked";
  const started = beads.filter((b) => !isEpic(b) && b.status === "in_progress");
  if (started.length && started.every(blocked)) {
    return { color: "red", why: started.length === 1 ? "The work in progress is blocked" : `All ${started.length} in-progress tasks are blocked` };
  }
  const watched = beads.filter((b) => !isEpic(b) && b.status !== "closed" && (top ? b.parent === top.id : true));
  const stuck = watched.filter(blocked);
  if (stuck.length) {
    const where = top ? ` in “${top.title}”` : "";
    return { color: "orange", why: stuck.length === 1 ? `“${stuck[0].title}” is blocked${where}` : `${stuck.length} tasks are blocked${where}` };
  }
  return started.length ? { color: "green", why: "All going" } : { color: "gray", why: "Nothing in progress" };
}
