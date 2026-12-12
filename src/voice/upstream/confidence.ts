// Copied from try-sparkle/sparkle @ 787cec14f52b7cc1556b948ac0055a43765f1f20
// Original path: apps/desktop/src/voice/confidence.ts
// Licensed under the Apache License, Version 2.0: see LICENSES/Apache-2.0.txt and NOTICE-sparkle
// at the repository root. "Sparkle" is a trademark of its owners; Yoke does not use it.
// Modified for Yoke: comments rewritten; the thresholds are 3 s and 10 s instead of 2/4/7/30 s;
// a draft ending in . ? or ! is `high` even when a splice comes before the mark.

// How finished does this dictated sentence SOUND? The confidence tier behind Speak's countdown.
//
// One pure function over one string: no network, no clock, no model call. It runs on every
// transcript chunk while the user is still speaking, so it must cost nothing and give the same
// answer for the same input.
//
// The tiers are THRESHOLDS, not delays: the countdown accumulates silence and compares it with the
// threshold the latest chunk implies, so a sentence that trails off moves its deadline away
// rather than restarting the clock (see ./autoSendTimer).

/** How finished the utterance sounds, worst to best: `verylow` → `low` → `normal` → `high`. */
export type Confidence = "high" | "normal" | "low" | "verylow";

/**
 * The silence each tier buys before the send fires, in milliseconds.
 *
 * Two prices, not four: a draft that ends on a finished sentence (`high`) sends after 3 s, and
 * anything still mid-sentence waits 10 s. The tiers still tell the cases apart for the log; only
 * the finished sentence is worth sending quickly. 3 s rather than 1 s because the transcriber
 * sometimes puts a full stop on an unfinished thought. 10 s outlasts a look at the screen without
 * leaving a finished thought that read as unfinished (a splice, say) sitting for half a minute.
 */
export const CONFIDENCE_THRESHOLD_MS: Record<Confidence, number> = {
  high: 3_000,
  normal: 10_000,
  low: 10_000,
  verylow: 10_000,
};

/** The threshold this tier is measured against. */
export function thresholdMs(tier: Confidence): number {
  return CONFIDENCE_THRESHOLD_MS[tier];
}

/**
 * Words that cannot end a thought: conjunctions, plus the prepositions, determiners and
 * auxiliaries that dangle the same way ("send it to", "look at the", "it should"). A trailing one
 * is the strongest "do not send" signal available without a model. `so` and `then` are included:
 * at the end of an unpunctuated transcript they almost always open a clause that hasn't landed,
 * and waiting a few seconds longer costs less than sending half a sentence.
 */
const TRAILING_CONJUNCTIONS = new Set([
  // coordinating
  "and", "but", "or", "nor", "for", "yet", "so", "plus",
  // subordinating / relative
  "because", "since", "although", "though", "while", "whereas", "unless", "until", "if",
  "when", "whenever", "where", "wherever", "after", "before", "as", "that", "which", "who",
  "whom", "whose", "than", "whether",
  // prepositions & particles that dangle
  "to", "of", "in", "on", "at", "by", "with", "from", "into", "onto", "about", "over",
  "under", "through", "between", "against", "toward", "towards", "upon", "within", "without",
  // determiners / quantifiers
  "the", "a", "an", "my", "your", "our", "their", "its", "his", "her", "this", "these",
  "those", "some", "any", "every", "each", "both", "either", "neither",
  // auxiliaries left hanging ("I was going to", "it should")
  "is", "are", "was", "were", "be", "been", "being", "am", "will", "would", "can", "could",
  "shall", "should", "may", "might", "must", "do", "does", "did", "have", "has", "had",
  // discourse markers that introduce the next clause
  "then", "also", "however", "therefore", "meanwhile", "besides",
]);

/**
 * The narrow set that can't end a sentence even with a stop on it: unlike the lists around it,
 * no "Turn it on.", "It works, though." or "Plan A." ends on one of these. Each is also in
 * TRAILING_CONJUNCTIONS or TRAILING_FILLERS, so a draft ending on one waits on the 10 s rung.
 */
export const NEVER_ENDS_A_SENTENCE = new Set([
  "and", "but", "or", "nor", "because", "although", "the", "an", "um", "uh", "erm", "er",
]);

/**
 * Hesitation noise. Weaker than a dangling conjunction: "add a login button, um" is a complete
 * instruction followed by a noise, so it earns `low` (a longer look) rather than `verylow`.
 */
const TRAILING_FILLERS = new Set([
  "um", "uh", "erm", "er", "ah", "hmm", "hm", "mmm", "mm", "like", "well", "okay", "ok",
  "right", "anyway", "actually", "basically", "literally", "just",
]);

/** Words that open a question: an unpunctuated one that starts like this has not finished. */
const QUESTION_OPENERS = new Set([
  "what", "why", "how", "when", "where", "who", "whom", "whose", "which",
  "is", "are", "was", "were", "do", "does", "did", "can", "could", "will", "would",
  "should", "shall", "may", "might", "have", "has", "had", "am",
]);

/** Sentence-ending punctuation. `…` is deliberately absent — an ellipsis is a trail-off, not a stop. */
const TERMINAL_PUNCTUATION = /[.!?！？。]$/;

/**
 * Punctuation that ends a clause but not a thought: comma, semicolon, colon, dashes and the
 * ellipsis (`...` too, which would otherwise read as a full stop). Tested against the raw trimmed
 * text, because tokenising strips edge punctuation first.
 */
const MID_CLAUSE_PUNCTUATION = /(\.\.\.|[,;:…–—-])$/;

/**
 * Past this many words, an utterance with no punctuation at all stops reading as a terse
 * instruction ("run the tests and push it") and reads as someone still mid-thought.
 */
export const LONG_UTTERANCE_WORDS = 6;

/** Strip punctuation from the edges of one token so `"button,"` and `"and,"` compare as words. */
function bareWord(token: string): string {
  return token.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "").toLowerCase();
}

/** The utterance's words, punctuation-stripped and lowercased. Empty for empty input. */
function words(transcript: string): string[] {
  return transcript
    .trim()
    .split(/\s+/)
    .map(bareWord)
    .filter((w) => w.length > 0);
}

/**
 * The coordinating conjunctions, which also open a fresh clause. Used by the splice check: a
 * capitalised `But`/`So`/`And` inside the text is a seam, a different signal from a dangling tail.
 */
const COORDINATING_CONJUNCTIONS = new Set(["and", "but", "or", "nor", "for", "yet", "so"]);

/**
 * Does this text join two separately transcribed utterances? Each can look complete on its own,
 * so the joined text can end on a clean full stop and still not be one thought.
 *
 * The seam is a sentence-cased coordinating conjunction (`But`, `So`, `And`) with no terminal
 * punctuation before it: a transcriber that starts a new sentence also ends the previous one, so
 * a capital without a stop before it came from a second utterance. The first word is exempt, and
 * all-caps words (`AND`, `OR`) are emphasis or operators, not seams.
 */
export function hasInteriorSplice(text: string): boolean {
  const tokens = text.trim().split(/\s+/).filter((t) => t.length > 0);
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    // A sentence-cased coordinating conjunction: the start of a fresh clause.
    if (!isSentenceCase(token)) continue;
    if (!COORDINATING_CONJUNCTIONS.has(bareWord(token))) continue;
    // With a stop before it, it is an ordinary new sentence.
    const prev = tokens[i - 1] ?? "";
    if (TERMINAL_PUNCTUATION.test(prev)) continue;
    return true;
  }
  return false;
}

/** First letter uppercase and the rest lowercase, ignoring punctuation: `But` yes, `AND` and `iOS` no. */
function isSentenceCase(token: string): boolean {
  const letters = token.replace(/[^\p{L}]/gu, "");
  if (letters.length === 0) return false;
  return /^\p{Lu}\p{Ll}*$/u.test(letters);
}

/**
 * Does this text stop mid-clause: on mid-clause punctuation, on a word that can't end a thought,
 * or with two utterances spliced together? The `verylow` rule of {@link confidence}. It is
 * narrower than `verylow`, which also covers an unclosed question.
 */
export function endsMidClause(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return false;
  // Raw text first: tokenising would strip the trailing punctuation.
  if (MID_CLAUSE_PUNCTUATION.test(trimmed)) return true;
  // So is the splice check, which needs the capitals and the missing stop.
  if (hasInteriorSplice(trimmed)) return true;
  const w = words(trimmed);
  const last = w[w.length - 1] ?? "";
  return TRAILING_CONJUNCTIONS.has(last);
}

/**
 * Does this text run on with no terminal punctuation for longer than a terse instruction? The
 * `low` rule of {@link confidence}.
 */
export function endsMidThought(text: string): boolean {
  return !TERMINAL_PUNCTUATION.test(text.trim()) && words(text).length > LONG_UTTERANCE_WORDS;
}

/**
 * How finished does this transcript sound? Worst first: the strongest "keep waiting" signal wins,
 * since one dangling conjunction settles it however clean the rest is. Empty input is `verylow`:
 * having heard nothing yet is not the same as having finished.
 */
export function confidence(transcript: string): Confidence {
  const w = words(transcript);
  if (w.length === 0) return "verylow";

  // The length check above means both exist; `?? ""` only satisfies the type checker.
  const first = w[0] ?? "";
  const last = w[w.length - 1] ?? "";
  const trimmed = transcript.trim();
  const hasTerminal = TERMINAL_PUNCTUATION.test(trimmed);
  const endsWithQuestionMark = /[?？]$/.test(trimmed);

  // A sentence mark at the end outweighs a splice earlier in the text: the last sentence is
  // finished. Not when a word that can't end a sentence sits right before the mark ("…, and.",
  // "… um."): transcribers put stops at pauses, and that tail is still unfinished. An ellipsis is
  // a trail-off, not a mark.
  if (hasTerminal && !MID_CLAUSE_PUNCTUATION.test(trimmed) && !NEVER_ENDS_A_SENTENCE.has(last)) return "high";

  // verylow: mid-clause (even with a stop on the end, "let's deploy it, and.") or spliced.
  if (endsMidClause(trimmed)) return "verylow";

  // An unclosed question: it opened like one and never got its mark.
  if (!hasTerminal && QUESTION_OPENERS.has(first)) return "verylow";

  // low: a trailing filler, or a long run with no punctuation.
  if (TRAILING_FILLERS.has(last)) return "low";

  if (endsMidThought(transcript)) return "low";

  // high: a closed sentence, or a complete question.
  if (endsWithQuestionMark && QUESTION_OPENERS.has(first)) return "high";
  if (hasTerminal) return "high";

  // normal: short, unpunctuated, no bad tail ("ship it").
  return "normal";
}
