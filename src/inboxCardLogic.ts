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
 *  recommends is the recommendation. `below` when the question was asked inside another card, whose
 *  conversation holds it: the chat leaves those out. */
export function askCard(text: string, below = false): InboxCard {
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
      needs: below
        ? `More than one answer. The whole message is in the conversation below${IMAGE.test(text) ? ", except its pictures, which this card can't show" : ""}.`
        : "More than one answer. The whole message is in the chat.",
      why: why || "The agent can't go on without your answers.",
      recommend: `Answer each one ${below ? "below" : "in the chat"}.`,
      approve: false,
      recommended: false,
    };
  }
  const needs = rest.find((s) => QUESTION.test(s)) ?? rest[0] ?? "";
  if (!why) why = rest.find((s) => s !== needs && !QUESTION.test(s)) ?? "";
  const empty = !!recommend && EMPTY_RECOMMEND.test(plain(recommend));
  // Say why Approve is missing: what the card leaves out is in the message.
  const pictured = !IMAGE.test(text) ? "" : below ? " It has a picture, which this card can't show." : " It has a picture, which the chat shows.";
  return {
    needs: (plain(needs) || "An answer from you.") + pictured,
    why: plain(why) || "The agent can't go on without your answer.",
    recommend: recommends > 1 ? `More than one recommendation. Pick one ${below ? "below" : "in the chat"}.` : (!empty && plain(recommend)) || "No recommendation was given.",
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
    recommend: plan.proposal ?? (plan.approve ? plan.how : "No recommendation was given."),
    approve: plan.approve,
    recommended: !!plan.proposal,
  };
}

/** Where an item's step is done: a message in the project's chat, or a pull request. */
export type StepPlace = { kind: "message"; id: string } | { kind: "pr"; repo: string | null; number: number };

const MESSAGE_ID = /(?<![\w./:-])(?:Yoke msg |msg-)([0-7][0-9A-HJKMNP-TV-Z]{25})(?![\w-])/g;

/** The chat messages `text` cites, in order. */
export const citedMessages = (text: string): string[] => [...text.matchAll(MESSAGE_ID)].map((m) => m[1]);

/** The first place a step names. Only the step's own words are read: a pull request that explains why
 *  it waits isn't where it is done. A message counts only when `inThread` says this project's chat
 *  holds it, as there is nothing to show otherwise. */
export function stepPlace(step: string, inThread: (id: string) => boolean): StepPlace | null {
  const message = [...step.matchAll(MESSAGE_ID)].find((m) => inThread(m[1]));
  let at = 0;
  for (const run of prReferences(step)) {
    if (run.kind === "pr" && !(message && message.index! < at)) return { kind: "pr", repo: run.repo, number: run.number };
    at += run.text.length;
  }
  return message ? { kind: "message", id: message[1] } : null;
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
 *  a merge commit, a merge request and the like. */
const MERGE_VERB = /\bmerg(?:e|es|ing)\b(?![\s-]+(?:queue|commits?|conflicts?|button|method|base|requests?|train|window|strategy|settings|rules)\b)/i;

/** Every pull request a merge approval names, in what it needs from the person, the recommendation
 *  and why it waits, each once, when the card asks about merging; null when it doesn't, or names
 *  none. `repo` is null for a bare number, which is the project's own repository's. Which of them is
 *  the one to merge isn't guessed from the words: the card shows them all. */
export function mergePrs(card: InboxCard): { repo: string | null; number: number }[] | null {
  const fields = [card.needs, card.recommend, card.why];
  if (!fields.some((t) => MERGE_VERB.test(t))) return null;
  const named = new Map<string, { repo: string | null; number: number }>();
  for (const text of fields)
    for (const ref of prReferences(text, true)) {
      if (ref.kind !== "pr") continue;
      // A repository is the same whatever its case.
      const key = `${ref.repo?.toLowerCase() ?? ""}#${ref.number}`;
      if (!named.has(key)) named.set(key, { repo: ref.repo, number: ref.number });
    }
  return named.size ? [...named.values()] : null;
}

/** A merge that isn't asked for: one the rest waits on or is told apart from ("once #12 merges", "without
 *  merging it", "#12 can't merge yet"), one to undo, or one said to be over ("the merge of #12 is done"). */
const MERGE_ASIDE =
  /\b(?:after|once|when|until|before|since|because|if|while|as|now that|without|instead of|rather than|not|never|cannot|(?:do|does|ca|wo|is)n['’]t|revert(?:ing)?|undo(?:ing)?|roll(?:ing)? back)\b[^,;:.]*|#\d+\s+merges\b|\bthe merge\b[^,;:.]*\b(?:is|was|has)\b/gi;
const ACTION = String.raw`(?:(?:re)?deploy(?:s|ing|ments?)?|releas(?:e|es|ing)|publish(?:es|ing)?|roll(?:s|ing)?[\s-]?(?:out|back)|revert(?:ing)?|undo(?:ing)?|buy(?:s|ing)?|purchas(?:e|es|ing)|pay(?:s|ing|ments?)?|spend(?:s|ing)?|subscri(?:be|bing|ption)|renew(?:s|ing|al)?|upgrad(?:e|es|ing))\b(?!\s+(?:PRs?|pull requests?|branch)\b)`;
/** What an approval can be for besides a merge, unless it only names the pull request ("the release PR"). */
const OTHER_ACTION = new RegExp(String.raw`\b${ACTION}`, "i");
/** Such an action asked for along with a merge, not one that only says what is merged ("merging the Vite upgrade"). */
const BESIDE_MERGE = new RegExp(String.raw`^(?:(?:the|a|an)\s+)?${ACTION}|(?:\b(?:and|then)|[&+])\s+(?:then\s+)?(?:(?:the|a|an)\s+)?${ACTION}`, "i");
/** Words that say nothing of what is approved: "it", "the proposed fix", "landing this PR". */
const SAYS_NOTHING = /\b(?:it|this|that|these|the|a|an|my|our|please|to|and|proposed|recommended|recommendation|above|fix|changes?|plan|PRs?|pull requests?|land(?:ing)?|ship(?:ping)?)\b/gi;
/** A sign of another language, whose "after" and "without" aren't known here. */
const NOT_ENGLISH = /(?![a-z])\p{L}|\b(?:el|la|los|las|del|de|para|una|que|le|les|du|avec|et|der|das|und|dem|mit|eine|nach|uma|il)\b/iu;
const LEADING_MERGE = /^(?:(?:the|a|el|la|le|il|der|das)\s+)?merg(?:e|es|ing)\b/i;

/** What a card whose words speak of merging (`mergePrs`) asks for: the `merge` itself; `both` a merge
 *  and something else; `other`, where a merge is only mentioned; or `unclear`, when the words don't
 *  settle it, as in a language not read here. Only a `merge` may be approved as one. */
export function mergeAsk(card: Pick<InboxCard, "needs" | "recommend">): "merge" | "both" | "other" | "unclear" {
  const asks = (text: string) => MERGE_VERB.test(text.replace(MERGE_ASIDE, " "));
  const opening = (text: string) => text.split(/[.;!?](?=\s|$)|\n/)[0].replace(/^\W*approve\b[\s:,]*/i, "");
  const says = (text: string) => /\p{L}/u.test(prReferences(text, true).map((r) => (r.kind === "pr" ? "" : r.text)).join(" ").replace(SAYS_NOTHING, " "));
  let ask = opening(card.needs);
  if (!says(ask)) {
    // "Approve PR #12." is for that pull request; "Approve." is for what is recommended.
    if (prReferences(ask, true).some((r) => r.kind === "pr")) return "merge";
    ask = opening(card.recommend);
  }
  const english = !NOT_ENGLISH.test(ask);
  if (asks(ask)) return english || LEADING_MERGE.test(ask) ? (BESIDE_MERGE.test(ask) ? "both" : "merge") : "unclear";
  if (asks(card.needs) || asks(card.recommend)) return english ? "both" : "unclear";
  return OTHER_ACTION.test(ask) ? "other" : "unclear";
}
