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
/** A numbered or lettered item ("1.", "2)", "A)", "(b)", "**C:**", "Option D", "Q1", "❓"): the message asks more
 *  than one thing. A mark is followed by a space, so "10:30" and "2.0" are no items. */
const LIST_ITEM = /^(?:[-*>]\s*)*(?:❓|(?:\*\*|__)?(?:\(?(?:\d{1,2}|[A-Za-z])[.):](?=\s|\*\*|__|$)|[A-Z],\s|option\s+[A-Za-z0-9]\b|q\d{1,2}\b))/iu;
/** A recommendation that names nothing to do: "This is my recommendation.", "I recommend yes." */
const EMPTY_RECOMMEND = /^(?:(?:this|that|here)(?:\s+is|'s|’s)\s+(?:my|our)\s+recommendation|(?:i|we)\s+recommend(?:\s+\S+)?|my\s+recommendation(?:\s+is(?:\s+\S+)?)?)[\s.!:]*$/i;
const IMAGE = /!\[[^\]]*\]\([^)]*\)|<img\b/i;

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
  let why = "", recommend = "", recommends = 0, list = false;
  const prose: string[] = [];
  for (const raw of body.split(/\n/)) {
    const line = raw.trim();
    if (!line || /^#+\s/.test(line)) continue;
    list ||= LIST_ITEM.test(line);
    const label = LABEL.exec(line);
    if (label && WHY.test(label[1].trim())) { why ||= plain(label[2]); continue; }
    if (label && RECOMMEND.test(label[1].trim())) { recommend ||= plain(label[2]); recommends++; continue; }
    // Without bold marks, so a bold question still ends in "?".
    prose.push(...sentences(line.replace(/^[-*>]\s+|^\d+[.)]\s+/, "").replace(/\*\*/g, "")));
  }
  const recommending = prose.filter((s) => /\brecommend/i.test(s));
  recommends += recommending.length;
  if (!recommend) recommend = recommending[0] ?? "";
  const rest = prose.filter((s) => s !== recommend);
  const questions = prose.filter((s) => s.endsWith("?")).length;
  // Approve answers one ask the card shows in full: never a list of asks, more than one question or
  // recommendation, or options in pictures the card leaves out.
  const several = list || questions > 1;
  const single = !several && !IMAGE.test(text) && recommends <= 1;
  if (several) {
    // One line of several asks would misstate what's needed: the whole message says it.
    return {
      needs: "More than one answer. Discuss it to read the whole message.",
      why: why || "The agent can't go on without your answers.",
      recommend: "Discuss it to decide each one.",
      approve: false,
      recommended: false,
    };
  }
  const needs = rest.find((s) => s.endsWith("?")) ?? rest[0] ?? "";
  if (!why) why = rest.find((s) => s !== needs && !s.endsWith("?")) ?? "";
  // Say why Approve is missing: what the card leaves out is in the message.
  const pictured = IMAGE.test(text) ? " It has a picture the card can't show. Discuss it to see it." : "";
  return {
    needs: (plain(needs) || "An answer from you.") + pictured,
    why: plain(why) || "The agent can't go on without your answer.",
    recommend: recommends > 1 ? "More than one recommendation. Discuss it to pick one." : plain(recommend) || "No recommendation was given. Discuss it to decide.",
    // Approve answers a question the card shows, and names the recommendation it approves.
    approve: single && plain(needs).endsWith("?") && !EMPTY_RECOMMEND.test(plain(recommend)) && (!!recommend || ASKS_APPROVAL.test(needs)),
    recommended: !!recommend && recommends === 1,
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
  const quoted = card.recommend.replace(/(?<![\p{L}\p{N}_])@|@(?![\p{L}\p{N}_])/gu, "").replace(/\*\*|`/g, "").replace(/"/g, "'").replace(/\s+/g, " ").replace(/[\s.!?]+$/, "");
  const text = card.recommended ? `Approved your recommendation: "${quoted}". Go ahead.` : APPROVED;
  return asker ? `@${asker} ${text}` : text;
}
