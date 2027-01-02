import { decisionIn } from "./catchUpLogic";
import { readingMarker } from "./readingLogic";
import { meetingsIn } from "./meetingLogic";
import { asksUnmarked, isQuiet, isUrgent, needsAnswer, stripMarkers, type ReplyPart } from "./thread";

import { offersOption } from "./imageFeedbackLogic";

/** One piece of a turn's replies as the main chat draws them: a reply shown as it is, or a run of
 *  routine progress updates folded under one disclosure (`at`: the replies' indexes, in order). */
export type FoldPiece = { kind: "reply"; at: number } | { kind: "fold"; at: number[] };

/** Words that can mean a progress update asks something of a person, waits on someone, or reports
 *  being stuck or failing, or warns of something. When in doubt the update stays in view, so these
 *  are broad: word stems, either apostrophe, and the ways an ask is put without a question mark. */
const ATTENTION = /\b(block\w*|unblock\w*|stuck|approv\w*|need\w*|wait\w* (on|for)|permission\w*|decid\w*|decision\w*|sign[ -]?in|log[ -]?in|password\w*|can[\u0027\u2019]?t|cannot|couldn[\u0027\u2019]?t|won[\u0027\u2019]?t|unable|fail\w*|error\w*|crash\w*|broke\w*|please|confirm\w*|let me know|(could|can|would|will) you|whether|urgent|must|should|warn\w*|careful|risk\w*|authori[sz]\w*|choose|pick|reply|paus\w*|expir\w*|den(y|ies|ied|ying)|do not|don[\u0027\u2019]?t|cost\w*|turn on)\b/i;

/** Words that ask the person for something outright, wherever in a message they stand. */
const REQUEST = /\b(please|let me know|tell me|needs? (your?|from you)|only you can|your (approval|ok|yes|decision|call|answer|password|review|sign[ -]?off|go[ -]?ahead)|a?wait\w* (on |for )?your?|(could|can|would|will) you)\b/i;

/** A question mark that ends its sentence, whatever Markdown or quote closes after it. */
const QUESTION = /\?[*_~`"'\u201d\u2019)\]]*(\s|$)/;

/** Whether a reply is a routine progress update, which folds away while the work runs: not a
 *  final answer or status line, not edited by a reviewer, and carrying nothing that asks for a
 *  person's attention (a question, an urgent or needs-answer mark, an @-mention, a blocker, an
 *  approval, or a picture captioned as an option to choose). One that may ask or warn of something
 *  stays even once the answer is in, since the answer might not repeat it, or might have come
 *  before it. */
export function routine(r: ReplyPart): boolean {
  // The front line's first word on a message is no update on the work.
  if (r.front) return false;
  if (r.isFinal || r.note || r.review || needsAnswer(r.text) || isUrgent(r.text)) return false;
  // Any other mark is for Yoke to act on, so it isn't routine.
  if (/<!--\s*yoke:/.test(r.text)) return false;
  const text = stripMarkers(r.text);
  if (text.startsWith("_Reviewer objected:")) return false;
  if (QUESTION.test(text) || /(^|[\s(])@\S/.test(text) || ATTENTION.test(text)) return false;
  return !offersOption(text);
}

/** How to draw a turn's replies. While the work runs, each run of two or more routine updates folds
 *  into one piece, and the last reply, its latest status, stays in view. Once the final answer is
 *  in, it takes the place of the routine updates: even one alone folds. Anything else is drawn as
 *  it is and ends a run. */
export function foldReplies(replies: readonly ReplyPart[]): FoldPiece[] {
  const last = replies.at(-1);
  const answered = !!last && last.isFinal && !last.note;
  const min = answered ? 1 : 2;
  const out: FoldPiece[] = [];
  let run: number[] = [];
  const flush = () => {
    if (run.length >= min) out.push({ kind: "fold", at: run });
    else for (const at of run) out.push({ kind: "reply", at });
    run = [];
  };
  replies.forEach((r, at) => {
    if (at < replies.length - 1 && routine(r)) run.push(at);
    else {
      flush();
      out.push({ kind: "reply", at });
    }
  });
  flush();
  return out;
}

/** Whether a message an agent posted unasked folds away once a newer one is in: one its agent marked
 *  quiet, whoever it names, a question it has since marked settled (`settled`), or plain news. One
 *  that still asks, is urgent, @-mentions someone, was objected to, or opens with a word that can mean
 *  trouble stays: only the opening line is read for those words, since long news holds most of them
 *  somewhere. One with something to press stays whatever its mark: a picture to choose, a time for the
 *  calendar, or a decision to change. */
export function postFolds(r: ReplyPart, settled: boolean): boolean {
  const text = stripMarkers(r.text);
  if (isUrgent(r.text) || readingMarker(r.text) !== undefined || text.includes("_Reviewer objected:")) return false;
  if (offersOption(text) || meetingsIn(r.text).length || decisionIn(r.text)) return false;
  if (needsAnswer(r.text)) return settled;
  if (isQuiet(r.text)) return true;
  const opening = text.split("\n").find((line) => line.trim()) ?? "";
  return !QUESTION.test(text) && !asksUnmarked(r.text) && !REQUEST.test(text) && !/(^|[\s(])@\S/.test(text) && !ATTENTION.test(opening);
}

/** Cuts a thread's rows into those drawn as they are and runs of posts that fold. The newest post
 *  before anything else is said stays in view, whatever it is. `post` answers whether a row's post
 *  folds, and undefined for a row that isn't a post. */
export function foldPosts<T>(rows: readonly T[], post: (row: T) => boolean | undefined): (T | T[])[] {
  const out: (T | T[])[] = [];
  let run: T[] = [];
  const flush = () => {
    if (run.length) out.push(run);
    run = [];
  };
  rows.forEach((row, i) => {
    if (post(row) && i + 1 < rows.length && post(rows[i + 1]) !== undefined) run.push(row);
    else {
      flush();
      out.push(row);
    }
  });
  flush();
  return out;
}

/** The disclosure's words: how many updates, and who sent them, each name once. */
export function foldLabel(names: readonly string[]): string {
  const who = [...new Set(names)];
  return `${names.length} agent update${names.length === 1 ? "" : "s"} · ${who.join(", ")}`;
}
