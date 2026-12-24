import { isUrgent, needsAnswer, stripMarkers, type ReplyPart } from "./thread";

/** One piece of a turn's replies as the main chat draws them: a reply shown as it is, or a run of
 *  routine progress updates folded under one disclosure (`at`: the replies' indexes, in order). */
export type FoldPiece = { kind: "reply"; at: number } | { kind: "fold"; at: number[] };

/** Words that can mean a progress update asks something of a person, waits on someone, or reports
 *  being stuck or failing, or warns of something. When in doubt the update stays in view, so these
 *  are broad: word stems, either apostrophe, and the ways an ask is put without a question mark. */
const ATTENTION = /\b(block\w*|unblock\w*|stuck|approv\w*|need\w*|wait\w* (on|for)|permission\w*|decid\w*|decision\w*|sign[ -]?in|log[ -]?in|password\w*|can[\u0027\u2019]?t|cannot|couldn[\u0027\u2019]?t|won[\u0027\u2019]?t|unable|fail\w*|error\w*|crash\w*|broke\w*|please|confirm\w*|let me know|(could|can|would|will) you|whether|urgent|must|should|warn\w*|careful|risk\w*|authori[sz]\w*|choose|pick|reply|paus\w*|expir\w*|den(y|ies|ied|ying)|do not|don[\u0027\u2019]?t|cost\w*|turn on)\b/i;

/** Yoke's line that a reply went out unreviewed (`src-tauri/src/chat/review_queue.rs`), and nothing
 *  more. Other quiet or review lines can say something the person must see, such as an objection. */
const UNREVIEWED = /^\s*<!-- yoke:quiet -->\s*Unreviewed: [^\n]*\s*<!-- yoke:reviews [^>]*-->\s*$/;

/** A question mark that ends its sentence, whatever Markdown or quote closes after it. */
const QUESTION = /\?[*_~`"'\u201d\u2019)\]]*(\s|$)/;

/** Whether a reply is a routine progress update, which folds away while the work runs: not a
 *  final answer or status line, not edited by a reviewer, and carrying nothing that asks for a
 *  person's attention (a question, an urgent or needs-answer mark, an @-mention, a blocker or an
 *  approval). */
export function routine(r: ReplyPart): boolean {
  if (r.isFinal || r.note || r.review || needsAnswer(r.text) || isUrgent(r.text)) return false;
  // Any other mark is for Yoke to act on, so it isn't routine.
  if (/<!--\s*yoke:/.test(r.text)) return false;
  const text = stripMarkers(r.text);
  if (text.startsWith("_Reviewer objected:")) return false;
  if (QUESTION.test(text) || /(^|[\s(])@\S/.test(text) || ATTENTION.test(text)) return false;
  return true;
}

/** Whether the turn's final answer takes this progress update's place: a routine one, or Yoke's
 *  line that a reply went out unreviewed. One that may ask or warn of something stays, since the answer might
 *  not repeat it, or might have come before it. */
export function superseded(r: ReplyPart): boolean {
  return routine(r) || (!r.isFinal && UNREVIEWED.test(r.text));
}

/** How to draw a turn's replies. While the work runs, each run of two or more routine updates folds
 *  into one piece, and the last reply, its latest status, stays in view. Once the final answer is
 *  in, it takes the place of the routine updates: even one alone folds. Anything else is drawn as
 *  it is and ends a run. */
export function foldReplies(replies: readonly ReplyPart[]): FoldPiece[] {
  const last = replies.at(-1);
  const answered = !!last && last.isFinal && !last.note;
  const folds = answered ? superseded : routine;
  const min = answered ? 1 : 2;
  const out: FoldPiece[] = [];
  let run: number[] = [];
  const flush = () => {
    if (run.length >= min) out.push({ kind: "fold", at: run });
    else for (const at of run) out.push({ kind: "reply", at });
    run = [];
  };
  replies.forEach((r, at) => {
    if (at < replies.length - 1 && folds(r)) run.push(at);
    else {
      flush();
      out.push({ kind: "reply", at });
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
