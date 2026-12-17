// The card an Inbox item opens, like a Hands list entry: what is needed from the person, why it waits
// on them, the recommended action, then Approve and Discuss. Approve answers in place: a question
// gets "Approved. Go ahead." sent to the agent that asked, a blocked task gets it as a comment on
// the task with the Concierge told, as the Board's Approve does. Discuss opens the conversation.
import { call, render, state } from "../app";
import { APPROVED, commentTicket, unblockPlan, type BeadDetail } from "../boardLogic";
import { sendMessage, tellConcierge } from "../chat";
import { button, h } from "../dom";
import { askCard, approvalMessage, taskCard, type InboxCard } from "../inboxCardLogic";
import type { InboxItem } from "../inboxLogic";
import type { TaskNews } from "../taskNews";
import { closeX } from "./closeX";

export type CardSource =
  | { kind: "ask"; item: InboxItem; discuss: () => void }
  | { kind: "task"; news: Pick<TaskNews, "project" | "id" | "title">; discuss: () => void };

let open: CardSource | null = null;
/** A blocked task's card, read from its project; a string while it couldn't be. */
let task: { detail: BeadDetail; card: InboxCard | null } | string | null = null;
let posting = false;
let done = "";
let problem = "";
let shown: HTMLElement | null = null;
let drawn = "";
let opener: HTMLElement | null = null;
/** Each open counts up, so an answer for a card since closed is dropped. */
let opening = 0;

const project = (id: string) => state.projects.find((p) => p.id === id);

export function openInboxCard(source: CardSource) {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  open = source;
  task = null;
  posting = false;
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

export function closeInboxCard() {
  open = null;
  task = null;
  shown = null;
  drawn = "";
  opening++;
  render();
  const focus = opener;
  opener = null;
  queueMicrotask(() => focus?.isConnected && focus.focus({ preventScroll: true }));
}

/** Record the approval: in the chat for a question, as a task comment for a blocked task. */
export async function approve(source: CardSource): Promise<boolean> {
  if (posting) return false;
  const p = project(source.kind === "ask" ? source.item.project : source.news.project);
  if (!p) return false;
  posting = true;
  problem = "";
  render();
  let ok = false;
  try {
    if (source.kind === "ask") {
      ok = await sendMessage(p, approvalMessage(source.item.asker), undefined, false);
      if (!ok) problem = "The approval wasn't sent. Try again, or Discuss it in the chat.";
    } else if (task && typeof task !== "string") {
      const actor = await call<string>("bead_write", { id: p.id, bead: task.detail.bead.id, write: { kind: "comment", text: APPROVED } });
      ok = true;
      if (!(await tellConcierge(p, commentTicket(task.detail.bead, actor, APPROVED)))) problem = "Approved on the task, but the Concierge couldn't be told.";
    }
  } catch {
    problem = "The approval wasn't saved. Try again.";
  }
  posting = false;
  if (ok) done = source.kind === "ask" ? `Approved. Sent to ${source.item.asker ?? source.item.who}.` : "Approved. Posted on the task.";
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
  if (!open || state.mode.kind !== "inbox") return null;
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
  const key = JSON.stringify([title, where, card, note, posting, done, problem]);
  if (key !== drawn) {
    drawn = key;
    const approveButton = card?.approve && !done
      ? Object.assign(button(posting ? "Approving…" : "Approve", () => void approve(source), "approve"), { disabled: posting, title: `Sends "${APPROVED}"` })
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
