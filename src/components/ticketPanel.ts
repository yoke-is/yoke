// A support ticket beside the chat: before the first Send, a box that makes it; after, its number
// (which opens its page on yoke.is), a button that copies its link, both sides of its conversation
// and a box to answer.
import { LifeBuoy } from "lucide";
import { call } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { closeTicket, openTicket, sendTicket, type Ticket, type TicketMessage } from "../supportTicket";
import { copyButton } from "./copyButton";
import { sidePanel } from "./sidePanel";

/** What the panel says about who reads a ticket, before it is made and above its conversation. */
export const WHO_READS = "Yoke's support team reads this on yoke.is and answers here.";
export const LINK_NOTE = "Anyone with the link can read and answer this ticket.";

/** The ticket's state, in words. */
export function statusWords(status: string): string {
  if (status === "awaiting_user") return "Support answered";
  if (status === "resolved") return "Resolved";
  return "Waiting for support";
}

function time(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function line(m: TicketMessage): HTMLElement {
  const mine = m.role === "user";
  const when = time(m.created_at);
  return h("li", { class: `ticket-line${mine ? " mine" : ""}` },
    h("div", { class: "ticket-who muted" }, mine ? "You" : "Support", when ? `, ${when}` : ""),
    h("div", { class: "ticket-text" }, m.body));
}

function head(t: Ticket): HTMLElement {
  const pill = button(`#${t.number}`, () => void call("open_url", { url: t.url }).catch(() => {}), "ticket-number");
  pill.title = "Open this ticket on yoke.is";
  pill.setAttribute("aria-label", `Open ticket ${t.number} on yoke.is`);
  const copy = copyButton(() => t.url, `Copy the link to ticket ${t.number}`);
  copy.classList.add("ticket-copy");
  return h("div", { class: "ticket-made" },
    h("p", { class: "ticket-created" }, "Created ticket ", pill, copy),
    h("p", { class: "ticket-status muted", role: "status" }, statusWords(t.status)),
    h("p", { class: "note ticket-link-note" }, LINK_NOTE));
}

interface Drawn {
  project: string;
  number: number | null;
  panel: HTMLElement;
  top: HTMLElement;
  list: HTMLElement;
  box: HTMLTextAreaElement;
  send: HTMLButtonElement;
  error: HTMLElement;
  count: number;
}
let drawn: Drawn | null = null;

function make(p: Project, prefill: string): Drawn {
  const box = h("textarea", { class: "ticket-box", rows: "4", "aria-label": "Message to Yoke's support" }) as HTMLTextAreaElement;
  box.value = prefill;
  const error = h("p", { class: "ticket-error", role: "alert" });
  error.hidden = true;
  const top = h("div", { class: "ticket-top" });
  const list = h("ol", { class: "ticket-lines", "aria-live": "polite" });
  const go = () => {
    if (openTicket()?.sending) return;
    const text = box.value;
    void sendTicket(text).then((ok) => {
      // Only the words that went are cleared: anything typed while sending stays.
      if (ok && box.value === text) box.value = "";
    });
  };
  const send = button("Send", go, "btn primary ticket-send");
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      go();
    }
  });
  const form = h("div", { class: "ticket-compose" }, box, h("div", { class: "ticket-actions" }, error, send));
  const panel = sidePanel({ name: "ticket", label: "Support ticket", kicker: "Yoke support", icon: LifeBuoy, title: "New ticket", onClose: closeTicket }, top, list, form);
  panel.classList.add("ticket-panel");
  // The caret goes after the words the box starts with, so the person carries on from them.
  queueMicrotask(() => {
    if (!box.isConnected) return;
    box.focus();
    box.selectionStart = box.selectionEnd = box.value.length;
  });
  return { project: p.id, number: null, panel, top, list, box, send, error, count: -1 };
}

/** The ticket open in project `p`, if there is one. */
export function ticketPanel(p: Project): HTMLElement | null {
  const o = openTicket();
  if (!o || o.project !== p.id) {
    if (!o) drawn = null;
    return null;
  }
  if (drawn?.project !== p.id || (drawn.number !== null && drawn.number !== (o.ticket?.number ?? null))) drawn = make(p, o.prefill);
  const d = drawn;
  const t = o.ticket;
  d.number = t?.number ?? null;
  const title = d.panel.querySelector<HTMLElement>(".side-panel-head h3");
  if (title) title.textContent = t ? t.subject : "New ticket";
  d.top.replaceChildren(t ? head(t) : h("p", { class: "note ticket-who-reads" }, WHO_READS));
  const messages = t?.messages ?? [];
  d.list.replaceChildren(...messages.map(line));
  d.box.placeholder = t ? "Answer support" : "";
  d.send.disabled = o.sending;
  d.send.textContent = o.sending ? "Sending…" : t ? "Send" : "Create ticket";
  d.error.textContent = o.error ?? "";
  d.error.hidden = !o.error;
  // Only a new message scrolls to the newest, so a redraw never pulls someone reading back down.
  if (messages.length !== d.count) {
    d.count = messages.length;
    queueMicrotask(() => {
      const body = d.list.parentElement;
      if (body) body.scrollTop = body.scrollHeight;
    });
  }
  return d.panel;
}
