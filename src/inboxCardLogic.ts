/** What an Inbox item's card says: what is needed from the person, why it is waiting on them in one
 *  sentence, the recommended action, and whether one Approve answers it. Built from an agent's
 *  question in the chat, or from a blocked task's Unblock note on the Board. */
import { APPROVED, type UnblockPlan } from "./boardLogic";
import { prReferences } from "./prReferenceLogic";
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
/** A numbered or lettered item ("1.", "2)", "A)", "(b)", "**C:**", "Option D", "Q1 -", "❓"): the message asks more
 *  than one thing. A mark is followed by a space, so "10:30" and "2.0" are no items. */
const LIST_ITEM = /^(?:[-*>]\s*)*(?:❓|(?:\*\*|__)?(?:\(?(?:\d{1,2}|[A-Za-z])[.):](?=\s|\*\*|__|$)|option\s+[A-Za-z0-9]\b|q\d{1,2}(?=\s*[-:.)–—*]|$)))/iu;
/** An option written "A, …" or "**B, …**": a capital letter alone, so "I, for one" and "a, b" are no options. */
const LETTER_OPTION = /^(?:[-*>]\s*)*(?:\*\*|__)?[A-HJ-Z],\s/;
/** A sentence that asks: its last mark is a question mark, perhaps inside quotes or brackets. */
const QUESTION = /[?？][)"'”’»\]]*$/;
/** A recommendation that names nothing to do: "This is my recommendation.", "I recommend yes." */
const EMPTY_RECOMMEND =
  /^(?:(?:this|that|here)(?:\s+is|'s|’s)\s+(?:my|our)\s+recommendation|(?:(?:i|we)\s+recommend(?:\s+we)?|my\s+recommendation(?:\s+is)?)?\s*(?:yes(?:\s+please)?|no|it|this|that|so|ok|okay|approv(?:e|al|ing)(?:\s+it)?|doing\s+so|go(?:ing)?\s+ahead|proceed(?:ing)?)?)[\s.!:]*$/i;
const IMAGE = /!\[[^\]]*\]\([^)]*\)|<img\b/i;

/** Sentences of a line of prose: a stop, perhaps inside quotes or brackets, ends one only before a space,
 *  so "v1.2" and "a.json" stay whole. */
function sentences(text: string): string[] {
  return text.split(/(?<=[.!?？][)"'”’»\]]*)\s+/).map((s) => s.trim()).filter(Boolean);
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
    list ||= LIST_ITEM.test(line) || LETTER_OPTION.test(line);
    const label = LABEL.exec(line);
    if (label && WHY.test(label[1].trim())) { why ||= plain(label[2]); continue; }
    if (label && RECOMMEND.test(label[1].trim())) { recommend ||= plain(label[2]); recommends++; continue; }
    // Without paired bold marks, so a bold question still ends in "?" and "src/**/*.ts" stays whole.
    prose.push(...sentences(line.replace(/^[-*>]\s+|^\d+[.)]\s+/, "").replace(/(^|[\s("'“‘[])\*\*(?=\S)(.+?)(?<=\S)\*\*(?=$|[\s.,;:!?)"'”’»\]])/g, "$1$2")));
  }
  const recommending = prose.filter((s) => /\brecommend/i.test(s));
  recommends += recommending.length;
  if (!recommend) recommend = recommending[0] ?? "";
  const rest = prose.filter((s) => s !== recommend);
  const questions = prose.filter((s) => QUESTION.test(s)).length;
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
  const needs = rest.find((s) => QUESTION.test(s)) ?? rest[0] ?? "";
  if (!why) why = rest.find((s) => s !== needs && !QUESTION.test(s)) ?? "";
  const empty = !!recommend && EMPTY_RECOMMEND.test(plain(recommend));
  // Say why Approve is missing: what the card leaves out is in the message.
  const pictured = IMAGE.test(text) ? " It has a picture the card can't show. Discuss it to see it." : "";
  return {
    needs: (plain(needs) || "An answer from you.") + pictured,
    why: plain(why) || "The agent can't go on without your answer.",
    recommend: recommends > 1 ? "More than one recommendation. Discuss it to pick one." : (!empty && plain(recommend)) || "No recommendation was given. Discuss it to decide.",
    // Approve answers a question the card shows, and names the recommendation it approves.
    approve: single && QUESTION.test(plain(needs)) && !empty && (!!recommend || ASKS_APPROVAL.test(needs)),
    recommended: !!recommend && !empty && recommends === 1,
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

/** "merge", "merges" or "merging" as a verb: not "merged" (that one is done), nor the merge queue,
 *  a merge commit or a merge conflict. */
const MERGE_VERB = /\bmerg(?:e|es|ing)\b(?![\s-]+(?:queue|commits?|conflicts?|button|method|base|requests?|train|window|strategy|settings|rules)\b)/i;
/** Just before a pull request the words name as the one to merge, with at most three words between:
 *  "merging PR ", "merge the open fix PR ", "Merge: ". A word such as "after" between them points at
 *  another pull request: "merging the release after #12". */
const MERGE_BEFORE = new RegExp(`${MERGE_VERB.source}[:\\s]+(?:(?!(?:after|before|once|until|when|with|following|than)\\b)[\\w'-]+\\s+){0,3}$`, "i");

export type MergeAsk = { repo: string | null; number: number } | "unclear";

/** Between two pull requests of one list: "#12 and #13", "#12, then #13". Any other words between
 *  them ("#30 once #12 lands", "#12 (fixes #11)") end the list. */
const LIST_GAP = /^[\s,]*(?:(?:and|or|then|&|\+|\/)[\s,]*)*$/i;

/** The pull request a merge approval asks for: one named shortly after a word for merging in what it
 *  needs from the person, the recommendation or why it waits, with any listed straight after it
 *  taken as asked for too. `repo` is null for a bare number, which is the
 *  project's own repository's. "unclear" when that comes to more than one pull request (one Approve
 *  can't stand for them all), or when the card asks about merging and names a pull request but none
 *  as the one to merge; null when it names none. */
export function mergePr(card: InboxCard): MergeAsk | null {
  const fields = [card.needs, card.recommend, card.why];
  const asked = new Map<string, { repo: string | null; number: number }>();
  let named = false;
  for (const text of fields) {
    let at = 0;
    let merging = false;
    for (const ref of prReferences(text, true)) {
      if (ref.kind === "text") {
        if (!LIST_GAP.test(ref.text)) merging = false;
      } else {
        named = true;
        merging ||= MERGE_BEFORE.test(text.slice(Math.max(0, at - 60), at));
        // A repository is the same whatever its case. A bare number and the same PR by its
        // repository count as two, which only costs the Approve of a card that repeats itself.
        const key = `${ref.repo?.toLowerCase() ?? ""}#${ref.number}`;
        if (merging && !asked.has(key)) asked.set(key, { repo: ref.repo, number: ref.number });
      }
      at += ref.text.length;
    }
  }
  if (asked.size === 1) return [...asked.values()][0];
  if (asked.size > 1) return "unclear";
  return named && fields.some((t) => MERGE_VERB.test(t)) ? "unclear" : null;
}
