// What the Deploy tab says about a project's merge queue: pure, from what src-tauri/src/merge_queue.rs sends.
import { ago } from "../agoLogic";
import { spelled } from "../spelledName";

export type QueueState = "waiting" | "checking" | "passed" | "failing" | "merging" | "unknown";
export interface Queued { number: number; title: string; author: string | null; place: number; state: QueueState }
export type JumpStep = "waiting" | "moving" | "front" | "accepted" | "back" | "out" | "refused" | "unsure";
export interface QueueJump { number: number; by: string; at: number; step: JumpStep; why?: string; left_ms?: number }
export interface MergeQueue {
  /** Only on the Mac that has the project: others get the list without links. */
  repository?: string;
  queue: Queued[] | null;
  absent: boolean;
  failed: boolean;
  jump: QueueJump | null;
}

const STATES: Record<QueueState, string> = {
  waiting: "Not started",
  checking: "Checks running",
  passed: "Checks passed",
  failing: "Can't merge",
  merging: "Merging",
  unknown: "In the queue",
};

/** How long the outcome of a move stays on screen; one that needs someone to act stays a day. */
const SHOWN = 10 * 60_000;
const SHOWN_IF_LOST = 24 * 3_600_000;

export const intro = (n: number) => n === 0 ? "Nothing is waiting to merge."
  : n === 1 ? "1 PR. It merges once its checks pass."
  : `${n} PRs. They merge from the top, once their checks pass.`;

/** What a row says under its title, in order. */
export function meta(queue: Queued[], i: number): string[] {
  const pull = queue[i];
  const ahead = queue.slice(0, i).map(q => `#${q.number}`);
  const place = i === 0 ? (pull.state === "merging" ? "" : "Next to merge")
    : `Waiting behind ${ahead.length > 2 ? `${ahead.length} PRs` : ahead.join(" and ")}`;
  return [pull.author ? `@${spelled(pull.author)}` : "Unknown author", STATES[pull.state] ?? STATES.unknown, place].filter(Boolean);
}

export const jumping = (jump: QueueJump | null) => jump?.step === "waiting" || jump?.step === "moving";

/** Whether Jump queue would do anything for the row. */
export const canJump = (queue: Queued[], i: number) => i > 0 && queue[i].state !== "merging" && queue[i].state !== "failing";

/** What to say of the latest move, if anything; `left` is how long Undo still works. */
export function jumpLine(jump: QueueJump, queue: Queued[], now: number, left: number): { text: string; undo: boolean } | null {
  const say = (text: string) => ({ text, undo: false });
  const listed = queue.some(q => q.number === jump.number);
  if (jump.step === "waiting" && left > 0) {
    const seconds = Math.ceil(left / 1000);
    return { text: `Moves to the front in ${seconds} ${seconds === 1 ? "second" : "seconds"}. Checks already running start again.`, undo: true };
  }
  if (jumping(jump)) return say("Moving to the front…");
  const age = Math.max(0, now - jump.at);
  if (jump.step === "out") return listed || age > SHOWN_IF_LOST ? null
    : say(`#${jump.number} is out of the merge queue: GitHub wouldn't move it or take it back. Add it again on GitHub.`);
  if (jump.step === "unsure") return age > SHOWN_IF_LOST ? null
    : say(listed ? "Couldn't confirm the move. Check the queue."
      : `Couldn't confirm the move, and #${jump.number} isn't in the queue now. If it should be, add it again on GitHub.`);
  if (age > SHOWN) return null;
  if (jump.step === "refused") return say(`#${jump.number} wasn't moved. ${jump.why ?? ""}`.trim());
  // Merged since, most likely: the row it was about is gone.
  if (!listed) return null;
  if (jump.step === "back") return say(`GitHub didn't take ${spelled(jump.by)}'s move to the front. It's back in the queue, at the place shown.`);
  if (jump.step === "accepted") return say(`GitHub accepted ${spelled(jump.by)}'s move to the front, ${ago(age)}.`);
  return say(`Moved to the front by ${spelled(jump.by)}, ${ago(age)}`);
}
