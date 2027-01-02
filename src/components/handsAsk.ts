/** What a task's item under Only you can do says of its blocker, the proposed fix and what the person
 *  can do, as the task's Needs you box does, with Approve beside them. */
import { call, render, state } from "../app";
import { APPROVED, UNBLOCK, unblockPlan, type BeadDetail } from "../boardLogic";
import { button, focusKeyed, h, type Child } from "../dom";
import { asksMerge, taskCard } from "../inboxCardLogic";
import { peopleOnly } from "../logic";
import { roleIn } from "../role";
import { seenTaskNews } from "../taskNews";
import { rereadMergeAsks, waitingNote } from "./mergeApprovals";
import { approveTask, approvedHere, noteKey, withdrawApproval } from "./taskApproval";

/** What the last press on each task's item came to, by project and task, until the next one. It shows
 *  beside the notes in `keys` only: a newer one asks anew. */
const said = new Map<string, { note: string; keys: string[] }>();
const busy = new Map<string, string>();

async function press(project: string, task: string, words: string, key: string, act: (keys: string[]) => Promise<string>) {
  const at = `${project} ${task}`;
  if (busy.has(at)) return;
  busy.set(at, words);
  said.delete(at);
  render();
  const keys = [key];
  const note = await act(keys).catch(() => "Something went wrong. Open the task to see where it stands.");
  busy.delete(at);
  if (note) said.set(at, { note, keys });
  rereadMergeAsks(project);
  render();
}

/** The task is read again first: only the note the item showed is approved, and only while it waits. */
async function approve(project: string, task: string, shown: string, keys: string[]): Promise<string> {
  const p = state.projects.find((x) => x.id === project);
  if (!p) return "This project isn't in Yoke any more.";
  const detail = await call<BeadDetail>("bead_show", { id: project, bead: task }).catch(() => null);
  if (!detail) return "The task couldn't be read, so nothing was approved. Try again.";
  const now = noteKey(project, task, detail.comments);
  if (now !== shown) {
    keys.push(now);
    return "What it asks has changed, so nothing was approved. Read it again first.";
  }
  const plan = unblockPlan(detail.bead, new Map([[task, detail.bead]]), detail.comments);
  if (!plan) return "This task doesn't need you any more, so nothing was approved.";
  if (!plan.approve && approvedHere(shown) !== "untold") return plan.approved ? "" : "It has no approval to give any more.";
  const { reached, note } = await approveTask(p, detail.bead, detail.comments);
  if (reached) seenTaskNews([{ project, id: task }]);
  // While it is only untold, the item says so itself.
  return approvedHere(shown) ? "" : note;
}

export function handsAsk(project: string, task: string, say: (text: string, part: string) => Child[], steps: HTMLElement, openCard: () => void): HTMLElement | null {
  const read = waitingNote(project, task);
  const p = state.projects.find((x) => x.id === project);
  const at = `${project} ${task}`;
  const plan = read && unblockPlan(read.bead, read.all, read.comments);
  if (!read || !plan || !p) return null;
  const noted = read.comments.some((c) => UNBLOCK.test(c.text.replace(/\r\n?/g, "\n")));
  const known = plan.blockers.length || read.bead.labels.includes("stalled") ? plan.why : "No blocker details yet.";
  const part = (title: string, name: string, text: string) => h("div", { class: "hands-ask-part" }, h("strong", {}, title), h("div", {}, ...say(text, name)));
  const key = noteKey(project, task, read.comments);
  const mine = approvedHere(key);
  const noAgents = peopleOnly(p, state.status.get(project));
  const sending = busy.get(at);
  const actions: HTMLElement[] = [];
  const add = (label: string, name: string, onPress: () => void, cls: string, title: string) => {
    // The words that follow a press take the keyboard, so a held Enter can't press what comes next.
    const b = focusKeyed(button(label, onPress, cls), `hands-${name}:${at}`, `hands-said:${at}`);
    b.title = title;
    b.setAttribute("aria-label", `${label}: ${read.bead.title}`);
    b.disabled = !!sending;
    actions.push(b);
  };
  const send = () => void press(project, task, "Approving…", key, (keys) => approve(project, task, key, keys));
  if (roleIn(project) === "host") {
    if (mine === "untold") add("Tell the Concierge", "tell", send, "approve", "Tells the Concierge you approved it");
    else if (!mine && plan.approve) {
      // A merge is approved only on the card, which checks its pull request on GitHub first.
      if (asksMerge(taskCard(plan)!)) add("Review", "review", openCard, "approve", "Shows what it asks to merge before you approve");
      else add("Approve", "approve", send, "approve", `Posts "${APPROVED}" on the task${noAgents ? "" : "; the Concierge is told too"}`);
    }
    if (mine) add("Undo", "undo", () => void press(project, task, "Withdrawing…", key, () => withdrawApproval(p, read.bead, key).then((r) => r.note)), "link", `Withdraws your approval on the task${noAgents ? "" : " and tells the Concierge"}`);
  }
  const last = said.get(at);
  const words = sending ?? [last?.keys.includes(key) ? last.note : "", mine === "told" || (!mine && plan.approved) ? "Approved on the task." : mine ? "Approved on the task, but the Concierge wasn't told." : ""].filter(Boolean).join(" ");
  const status = words ? focusKeyed(h("p", { class: "hands-ask-said", role: "status", tabindex: "-1" }, words), `hands-said:${at}`) : null;
  return h("div", { class: "hands-ask" },
    part("The blocker", "blocker", plan.blocker ?? known),
    part("Proposed fix", "fix", plan.proposal ?? "No separate fix was recorded."),
    noted ? part("What you can do", "how", plan.how) : null,
    steps,
    status,
    actions.length ? h("div", { class: "hands-ask-actions" }, ...actions) : null);
}
