// The card an Inbox item opens, like a Hands list entry: what is needed from the person, why it waits
// on them, the recommended action, then Approve and Discuss. Approve answers in place: a question
// gets "Approved. Go ahead." sent to the agent that asked, a blocked task gets it as a comment on
// the task with the Concierge told, as the Board's Approve does. Discuss opens the conversation.
import { call, render, state } from "../app";
import { APPROVED, UNBLOCK, commentTicket, unblockPlan, type BeadDetail } from "../boardLogic";
import { sendMessage, tellConcierge } from "../chat";
import { button, h } from "../dom";
import { askCard, approvalMessage, taskCard, type InboxCard } from "../inboxCardLogic";
import type { InboxItem } from "../inboxLogic";
import type { TaskNews } from "../taskNews";
import { closeX } from "./closeX";

/** `approved` runs once Approve has recorded the approval, even if the card was closed by then. */
export type CardSource =
  | { kind: "ask"; item: InboxItem; discuss: () => void; approved?: () => void }
  | { kind: "task"; news: Pick<TaskNews, "project" | "id" | "title">; discuss: () => void; approved?: () => void };

let open: CardSource | null = null;
/** A blocked task's card, read from its project; a string while it couldn't be. */
let task: { detail: BeadDetail; card: InboxCard | null } | string | null = null;
/** The open card whose approval is being sent; one at a time, whichever card is open meanwhile. */
let posting: number | null = null;
let done = "";
let problem = "";
let shown: HTMLElement | null = null;
let drawn = "";
let opener: HTMLElement | null = null;
/** Each open counts up, so an answer for a card since closed is dropped. */
let opening = 0;
/** Asks approved on their task whose Concierge wasn't told, by project, task and Unblock note: Approve
 *  again only tells it. A task blocked anew has a new note, so its approval is posted again. */
const untold = new Map<string, string>();

const project = (id: string) => state.projects.find((p) => p.id === id);

export function openInboxCard(source: CardSource) {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  open = source;
  task = null;
  done = problem = "";
  shown = null;
  drawn = "";
  const at = ++opening;
  if (source.kind === "task") {
    // Its own blockers aren't loaded here; the Unblock note is what says what the person can do.
    void call<BeadDetail>("bead_show", { id: source.news.project, bead: source.news.id })
      .then((detail) => ({ detail, card: taskCard(unblockPlan(detail.bead, new Map([[detail.bead.id, detail.bead]]), detail.comments)) }))
      .then(
        (read) => {
          if (at !== opening) return;
          task = read;
          render();
        },
        () => {
          if (at !== opening) return;
          task = "This task couldn't be read. Discuss opens it on the Board.";
          render();
        },
      );
  }
  render();
}

/** Forget the card without drawing: it is closed, or the Inbox it sat over is gone. */
function forget() {
  open = null;
  task = null;
  shown = null;
  drawn = "";
  opening++;
}

export function closeInboxCard() {
  forget();
  render();
  const focus = opener;
  opener = null;
  queueMicrotask(() => focus?.isConnected && focus.focus({ preventScroll: true }));
}

/** Record the approval: in the chat for a question, as a task comment for a blocked task. */
export async function approve(source: CardSource): Promise<boolean> {
  if (posting !== null) return false;
  const p = project(source.kind === "ask" ? source.item.project : source.news.project);
  const bead = task && typeof task !== "string" ? task.detail.bead : null;
  if (!p || (source.kind === "task" && !bead)) return false;
  const at = (posting = opening);
  problem = "";
  render();
  let ok = false;
  /** The approval reached the agent: sent to it, or posted on the task with the Concierge told. */
  let reached = false;
  let note = "";
  try {
    if (source.kind === "ask") {
      reached = ok = await sendMessage(p, approvalMessage(source.item.asker, askCard(source.item.text)), undefined, false);
      if (!ok) note = "The approval wasn't sent. Try again, or Discuss it in the chat.";
    } else if (bead) {
      const comments = task && typeof task !== "string" ? task.detail.comments : [];
      // The note unblockPlan reads, found the same way.
      const unblock = [...comments].reverse().find((c) => UNBLOCK.test(c.text.replace(/\r\n?/g, "\n")));
      const key = JSON.stringify([p.id, bead.id, unblock?.created_at ?? null, unblock?.text ?? null]);
      const actor = untold.get(key) ?? (await call<string>("bead_write", { id: p.id, bead: bead.id, write: { kind: "comment", text: APPROVED } }));
      ok = true;
      untold.set(key, actor);
      reached = await tellConcierge(p, commentTicket(bead, actor, APPROVED)).catch(() => false);
      if (reached) untold.delete(key);
      if (!reached) note = "Approved on the task, but the Concierge wasn't told. Discuss it on the Board so its agent sees it.";
    }
  } catch {
    note = "The approval wasn't saved. Try again.";
  }
  posting = null;
  // Until the agent can know, the item stays listed: a failure on a card since closed shows there.
  if (reached) source.approved?.();
  // A card closed or replaced meanwhile keeps its own state.
  if (at === opening) {
    problem = note;
    if (ok) done = source.kind === "ask" ? `Approved. Sent to ${source.item.asker ?? source.item.who}.` : "Approved. Posted on the task.";
  }
  render();
  return ok;
}

function part(title: string, text: string): HTMLElement {
  return h("div", { class: "inbox-card-part" }, h("strong", {}, title), h("p", {}, text));
}

function cardOf(source: CardSource): { title: string; where: string; card: InboxCard | null; note: string } {
  if (source.kind === "ask") return { title: `${source.item.who} asks`, where: source.item.projectName, card: askCard(source.item.text), note: "" };
  const where = project(source.news.project)?.name ?? "";
  if (task === null) return { title: source.news.title, where, card: null, note: "Reading the task…" };
  if (typeof task === "string") return { title: source.news.title, where, card: null, note: task };
  return { title: source.news.title, where, card: task.card, note: task.card ? "" : "This task isn't blocked any more." };
}

/** The open card over the Inbox, or null. */
export function inboxCardOverlay(): HTMLElement | null {
  if (open && state.mode.kind !== "inbox") forget();
  if (!open) return null;
  const source = open;
  if (!shown) {
    const dialog = h("div", { class: "whats-new dialog hands inbox-card", role: "dialog", "aria-modal": "true", "aria-label": "What this needs from you" }, closeX(closeInboxCard), h("div", { class: "inbox-card-body" }));
    shown = h("div", { class: "whats-new-scrim" }, dialog);
    shown.addEventListener("click", (e) => e.target === shown && closeInboxCard());
    // Handled here, so the window's Escape doesn't also leave the Inbox.
    shown.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      closeInboxCard();
    });
    const el = shown;
    requestAnimationFrame(() => el.isConnected && el.querySelector<HTMLButtonElement>(".inbox-card-actions button, button")?.focus({ preventScroll: true }));
  }
  const { title, where, card, note } = cardOf(source);
  const sending = posting !== null;
  const key = JSON.stringify([title, where, card, note, sending, done, problem]);
  if (key !== drawn) {
    drawn = key;
    const approveButton = card?.approve && !done
      ? Object.assign(button(posting === opening ? "Approving…" : "Approve", () => void approve(source), "approve"), { disabled: sending, title: sending && posting !== opening ? "Waiting for the earlier approval to finish" : source.kind === "ask" ? `Sends "${approvalMessage(source.item.asker, card)}"` : `Posts "${APPROVED}" on the task; the Concierge is told too` })
      : null;
    const discuss = button("Discuss", () => { closeInboxCard(); source.discuss(); });
    // A redraw replaces the button that had focus; focus stays in the card, so Escape still closes it.
    const hadFocus = shown.contains(document.activeElement);
    queueMicrotask(() => {
      if (hadFocus && shown?.isConnected && !shown.contains(document.activeElement)) (approveButton && !approveButton.disabled ? approveButton : discuss).focus({ preventScroll: true });
    });
    shown.querySelector(".inbox-card-body")!.replaceChildren(
      h("h2", {}, title),
      h("p", { class: "muted" }, where),
      ...(card ? [part("What it needs from you", card.needs), part("Why it's waiting", card.why), part("Recommended", card.recommend)] : []),
      ...(note ? [h("p", { class: "muted" }, note)] : []),
      ...[done, problem].filter(Boolean).map((text) => h("p", { class: "notice", role: "status" }, text)),
      h("div", { class: "inbox-card-actions" }, ...[approveButton, discuss].filter((b): b is HTMLButtonElement => !!b)),
    );
  }
  return shown;
}
