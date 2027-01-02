/** Approving what a task's Unblock note asks, and taking that back: each is a comment on the task, its
 *  log, with the Concierge told. An Inbox item and the card it opens approve through here, so the two
 *  can't answer one note twice. */
import { call, state } from "../app";
import { APPROVED, UNBLOCK, WITHDRAWN, commentTicket, type Bead, type Comment } from "../boardLogic";
import { tellConcierge } from "../chat";
import { isUnconfirmed, peopleOnly, type Project } from "../logic";
import { unblockPlan, type BeadDetail } from "../boardLogic";

/** `ok`: the comment is on the task. `reached`: its Concierge knows too. `now`: the newer note that
 *  replaced the one being answered. */
export interface Answered { ok: boolean; reached: boolean; note: string; now?: string }

/** Notes approved from this window, by `noteKey`, with whose name each went under. A task blocked anew
 *  has a new note, so its approval is posted again. */
const here = new Map<string, string>();
/** Those of them whose Concierge wasn't told: Approve again only tells it. */
const untold = new Set<string>();
/** Notes being answered now. */
const sending = new Set<string>();
/** Approvals being saved: pressing it again elsewhere waits for that one's answer. */
const approving = new Map<string, Promise<Answered>>();

/** Which note of which task an approval answers: the one `unblockPlan` reads, found the same way. */
export function noteKey(project: string, task: string, comments: readonly Comment[]): string {
  const note = [...comments].reverse().find((c) => UNBLOCK.test(c.text.replace(/\r\n?/g, "\n")));
  return JSON.stringify([project, task, note?.created_at ?? null, note?.text ?? null]);
}

export const approvedHere = (key: string): "told" | "untold" | null => (!here.has(key) ? null : untold.has(key) ? "untold" : "told");

const post = (p: Project, bead: Bead, text: string) => call<string>("bead_write", { id: p.id, bead: bead.id, write: { kind: "comment", text } });
/** With no agents in the project there is nobody else to tell. */
const tell = async (p: Project, bead: Bead, actor: string, text: string) =>
  peopleOnly(p, state.status.get(p.id)) || await tellConcierge(p, commentTicket(bead, actor, text)).catch(() => false);

async function alone(key: string, answer: () => Promise<Answered>): Promise<Answered> {
  if (sending.has(key)) return { ok: false, reached: false, note: "" };
  sending.add(key);
  try {
    return await answer();
  } finally {
    sending.delete(key);
  }
}

/** Approves the note `key` names. The task is read again first: what a card or an item shows may have
 *  been approved since, here or in another window, or ask something else. */
export function approveTask(p: Project, task: string, key: string): Promise<Answered> {
  const nothing = (note: string, now?: string): Answered => ({ ok: false, reached: false, note, now });
  const answer = approving.get(key) ?? alone(key, async () => {
    const detail = await call<BeadDetail>("bead_show", { id: p.id, bead: task }).catch(() => null);
    if (!detail) return nothing("The task couldn't be read, so nothing was approved. Try again.");
    const { bead, comments } = detail;
    const now = noteKey(p.id, task, comments);
    if (now !== key) return nothing("What it asks has changed, so nothing was approved. Read it again first.", now);
    const plan = unblockPlan(bead, new Map([[task, bead]]), comments);
    if (!plan) return nothing("This task doesn't need you any more, so nothing was approved.");
    if (!plan.approve && !untold.has(key)) return plan.approved ? { ok: true, reached: here.has(key), note: "" } : nothing("It has no approval to give any more.");
    let actor = untold.has(key) ? here.get(key) : undefined;
    try {
      actor ??= await post(p, bead, APPROVED);
    } catch (e) {
      return { ok: false, reached: false, note: isUnconfirmed(e)
        ? "Yoke can't tell whether the approval was saved. Look at the task's comments before approving again."
        : "The approval wasn't saved. Try again." };
    }
    here.set(key, actor);
    untold.add(key);
    const reached = await tell(p, bead, actor, APPROVED);
    if (reached) untold.delete(key);
    return { ok: true, reached, note: reached ? "" : "Approved on the task, but the Concierge wasn't told. Open it on the Board and tell its agent." };
  }).finally(() => approving.delete(key));
  approving.set(key, answer);
  return answer;
}

/** Undo of an approval made here. It stops nothing by itself: the agents are told. */
export function withdrawApproval(p: Project, bead: Bead, key: string): Promise<Answered> {
  return alone(key, async () => {
    let actor: string;
    try {
      actor = await post(p, bead, WITHDRAWN);
    } catch (e) {
      return { ok: false, reached: false, note: isUnconfirmed(e)
        ? "Yoke can't tell whether the approval was withdrawn. Look at the task's comments."
        : "The approval wasn't withdrawn. Try again." };
    }
    here.delete(key);
    untold.delete(key);
    const reached = await tell(p, bead, actor, WITHDRAWN);
    return { ok: true, reached, note: reached
      ? "Approval withdrawn. What the agents already did stays."
      : "Approval withdrawn on the task, but the Concierge wasn't told. Open it on the Board and tell its agent." };
  });
}
