/** What an Inbox item's card says: what is needed from the person, why it is waiting on them in one
 *  sentence, the recommended action, and whether one Approve answers it. Built from an agent's
 *  question in the chat, or from a blocked task's Unblock note on the Board. */
import { APPROVED, type UnblockPlan } from "./boardLogic";
import { NEEDS_ANSWER_MARKER } from "./thread";

export interface InboxCard {
  needs: string;
  why: string;
  recommend: string;
  /** Approve says yes to the recommendation, or to the approval asked for. */
  approve: boolean;
  /** The agent gave a recommendation, which Approve then names. */
  recommended: boolean;
}

const LABEL = /^[ \t>*_-]*(?:\*\*)?([A-Za-z][A-Za-z ']{1,30}?)(?:\*\*)?[ \t]*:(?:\*\*)?[ \t]*(\S.*)$/;
const WHY = /^(?:why|the blocker|blocker|blocked|blocked because|because|context|reason)$/i;
const RECOMMEND = /^(?:recommendation|recommended|my recommendation|i recommend|proposed fix|suggestion|suggested)$/i;
const ASKS_APPROVAL = /\b(?:approve|approval|go ahead|ok to|okay to|shall i|should i|can i|may i|green light)\b/i;

/** Sentences of a line of prose: a stop ends one only before a space, so "v1.2" and "a.json" stay whole. */
function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

const plain = (s: string) => s.replace(/\s+/g, " ").trim();

/** The card for an agent's question. A labelled line ("Why:", "Recommendation:") is read as such;
 *  otherwise the question is what's needed, the sentence before it is why, and a sentence that
 *  recommends is the recommendation. */
export function askCard(text: string): InboxCard {
  const body = text.replace(NEEDS_ANSWER_MARKER, "").replace(/```[\s\S]*?```/g, "").replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  let why = "", recommend = "";
  const prose: string[] = [];
  for (const raw of body.split(/\n/)) {
    const line = raw.trim();
    if (!line || /^#+\s/.test(line)) continue;
    const label = LABEL.exec(line);
    if (label && WHY.test(label[1].trim())) { why ||= plain(label[2]); continue; }
    if (label && RECOMMEND.test(label[1].trim())) { recommend ||= plain(label[2]); continue; }
    prose.push(...sentences(line.replace(/^[-*>]\s+|^\d+[.)]\s+/, "")));
  }
  if (!recommend) recommend = prose.find((s) => /\brecommend/i.test(s)) ?? "";
  const rest = prose.filter((s) => s !== recommend);
  const needs = rest.find((s) => s.endsWith("?")) ?? rest[0] ?? "";
  if (!why) why = rest.find((s) => s !== needs && !s.endsWith("?")) ?? "";
  return {
    needs: plain(needs) || "An answer from you.",
    why: plain(why) || "The agent can't go on without your answer.",
    recommend: plain(recommend) || "No recommendation was given. Discuss it to decide.",
    approve: !!recommend || ASKS_APPROVAL.test(needs),
    recommended: !!recommend,
  };
}

/** The card for a blocked task, from its Unblock plan (`unblockPlan`); null when it isn't blocked. */
export function taskCard(plan: UnblockPlan | null): InboxCard | null {
  if (!plan) return null;
  return {
    needs: plan.how,
    why: plan.blocker ?? plan.why,
    recommend: plan.proposal ?? (plan.approve ? plan.how : "Discuss it with the project lead."),
    approve: plan.approve,
    recommended: !!plan.proposal,
  };
}

/** What Approve sends in the chat, to the agent that asked (the Concierge when none is named): it
 *  names the recommendation approved, so a choice between options isn't left to a guess. */
export function approvalMessage(asker: string | undefined, card: Pick<InboxCard, "recommend" | "recommended">): string {
  // Quoted as the agent wrote it, without its @-names, which would reach other agents: only an @
  // between two letters or digits, as in an email address, stays.
  const quoted = card.recommend.replace(/(?<![\p{L}\p{N}_])@|@(?![\p{L}\p{N}_])/gu, "").replace(/"/g, "'").replace(/\s+/g, " ").replace(/[\s.!?]+$/, "");
  const text = card.recommended ? `Approved your recommendation: "${quoted}". Go ahead.` : APPROVED;
  return asker ? `@${asker} ${text}` : text;
}
