// The line under a message the front line took: how its handoff stands, in words. The Mac reads it
// from the message's saved record (`HandoffLine` in src-tauri/src/chat/live_line.rs).

import { isReaction } from "./imageFeedbackLogic";
import { lookedFor, SLOW_MS, waitingSince, type Turn } from "./thread";

export interface HandoffLine {
  id: string;
  stage: "replying" | "saved" | "held" | "sent" | "unconfirmed" | "picked_up" | "findings_in" | "unanswered";
  /** The agent that has it or gets it next, by name. None when it went unanswered and that one never had it. */
  to?: string;
  /** Who the lead gave it on to itself, by name, and when. `moved`: a usage limit moved it to that one since. */
  given?: { to: string; since: number; moved?: boolean };
  /** Its ticket holds the words, so nothing says when it is picked up. */
  unseen?: boolean;
  /** When its agent picked it up. None once a usage limit moved it to another, unless the pickup is known to be that one's. */
  at?: number;
  /** When the agent it waits on was given it, or may have been. None while none has it. */
  since?: number;
  /** The ticket that asks the lead to answer from the findings. */
  lead_ticket?: string;
  /** What it waits for, when it is held. */
  words?: string;
  /** Yoke does nothing more by itself, so the person can ask again. */
  ask: boolean;
}

/** Which agent's turn message `h` waits on now, by name; none while no agent has it. */
export function waitsOn(h: HandoffLine): string | undefined {
  if (h.stage === "findings_in") return "sous";
  return h.stage === "sent" || h.stage === "picked_up" ? h.to : undefined;
}

/** `h` as it stands for message `t`: with the agent the lead gave it on to, until that one's findings
 *  are in the thread and the lead has it again. */
export function followed(t: Pick<Turn, "handedOff">, h: HandoffLine): HandoffLine {
  const { given, ...line } = h;
  // Ask again reaches the lead, which no longer has it.
  return given && t.handedOff ? { ...h, stage: "picked_up", to: given.to, since: given.since, at: undefined, ask: false } : line;
}

/** Whether the agent message `t` waits on has had it for 10 minutes. The wait counts from when that
 *  agent was given it, which can be long after the message was sent, or from the last ask since. */
export function isLate(t: Turn, h: HandoffLine, now: number): boolean {
  return !!waitsOn(h) && h.since !== undefined && now - Math.max(waitingSince(t), h.since) >= SLOW_MS;
}

/** Where message `h` stands. `lead` and `to` are what the chat calls the lead and the agent that has
 *  it, `active` is the ticket the lead is on, `clock` gives a time as the chat writes it, and `blocked`
 *  says that the agent it waits on is. */
export function handoffWords(h: HandoffLine, lead: string, to: string, active: string | null | undefined, clock: (at: number) => string, blocked = false): string {
  if (blocked && waitsOn(h)) return h.stage === "findings_in" ? `Findings are in, waiting for ${lead}, who is blocked` : `Waiting for ${to}, who is blocked`;
  switch (h.stage) {
    case "replying":
      return `${lead} is replying`;
    case "saved":
      return `Waiting to go to ${to}`;
    case "held":
      return (h.words ?? "This waits for your Approve.").replace(/\.$/, "");
    case "sent":
      // Its file is gone, so the agent may have taken it.
      if (h.ask) return `Sent to ${to} · Yoke can't tell if it was picked up`;
      return h.unseen ? `Sent to ${to}` : `Sent to ${to} · not picked up yet`;
    case "unconfirmed":
      return `May not have reached ${to}`;
    case "picked_up":
      if (h.given && !h.given.moved) return `${lead} passed this to ${to}`;
      return h.at === undefined ? `With ${to}` : `With ${to} · picked up ${clock(h.at)}`;
    case "findings_in":
      if (h.lead_ticket && active === h.lead_ticket) return `${lead} is finishing the answer`;
      return h.ask ? `Findings are in, but ${lead} hasn't answered` : `Findings are in, waiting for ${lead}`;
    case "unanswered":
      return h.to ? `${to} had it and didn't answer` : "It was picked up, but no answer came";
  }
}

/** Whether "Received" shows under a person's own message: it is saved, and an answer to it is still
 *  to come. `server`: the project is on its server, where only a message to an agent waits. */
export function isReceived(t: Turn, now: number, server = false): boolean {
  return !t.answered && !t.cancelled && !t.deleted && !t.notSent && !t.posted && !t.steered && !t.interrupted && !t.bot && !t.toPeople
    && (!server || !!t.cook) && !isReaction(t) && lookedFor(t, now);
}
