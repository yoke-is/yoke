// A support ticket beside the chat: before the first Send, a box that makes it; after, its number
// (which opens its page on yoke.is), a button that copies its link, both sides of its conversation
// and a box to answer. All of the person's tickets open over it, to pick another.
import { Check, LifeBuoy, Link } from "lucide";
import { call } from "../app";
import { sendKeyHint, sendsNow } from "../sendKey";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { closeTicket, openTicket, openTicketList, sendSelection, sendTicket, ticketError, ticketList, type OpenTicket, type Ticket, type TicketMessage } from "../supportTicket";
import { chatTaskRequest } from "./chatTaskPanel";
import { LINK_COPIED_MS, writeClipboard } from "./copyButton";
import { icon } from "./icons";
import { sidePanel } from "./sidePanel";
import { ticketListPanel } from "./ticketListPanel";
import { statusWords, ticketTime } from "./ticketWords";
import { connectionsRunning } from "../stopSignal";

/** What the panel says about who reads a ticket, before it is made and above its conversation. */
export const WHO_READS = "Yoke's support team reads this on yoke.is and answers here.";
export const LINK_NOTE = "Anyone with the link can read and answer this ticket.";

function line(m: TicketMessage): HTMLElement {
  const mine = m.role === "user";
  const when = ticketTime(m.created_at);
  return h("li", { class: `ticket-line${mine ? " mine" : ""}` },
    h("div", { class: "ticket-who muted" }, mine ? "You" : "Support", when ? `, ${when}` : ""),
    h("div", { class: "ticket-text" }, m.body));
}

/** Copies the open ticket's link, and says for a moment that it did, or that it couldn't. */
function copyLink(o: OpenTicket): HTMLButtonElement {
  const show = (label: string) => b.replaceChildren(icon(label === "Copied" ? Check : Link, 14), label);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const say = (label: string) => {
    show(label);
    clearTimeout(timer);
    timer = setTimeout(() => show("Copy link"), LINK_COPIED_MS);
  };
  // Through a promise, so a missing clipboard (it throws) fails like a refused write.
  const b = button("", () => void Promise.resolve().then(() => writeClipboard(o.ticket!.url)).then(
    () => say("Copied"),
    (err) => {
      console.error("copy", err);
      say("Couldn't copy");
    },
  ), "btn link-action ticket-copy");
  show("Copy link");
  return focusKeyed(b, "ticket:copy");
}

/** `picked`: it came from the list, so it may have been made long ago or elsewhere. `linkDead`: its
 *  link no longer works, so it isn't offered to copy or said to open the ticket. The number stays:
 *  the page it opens leads to Your tickets. */
function head(t: Ticket, copy: HTMLElement, picked: boolean, linkDead: boolean): HTMLElement {
  const pill = button(`#${t.number}`, () => void call("open_url", { url: t.url }).catch(() => {}), "ticket-number");
  pill.title = "Open this ticket on yoke.is";
  pill.setAttribute("aria-label", `Open ticket ${t.number} on yoke.is`);
  return h("div", { class: "ticket-made" },
    h("p", { class: "ticket-created" }, picked ? "Ticket " : "Created ticket ", pill, linkDead ? null : copy),
    h("p", { class: "ticket-status muted", role: "status" }, statusWords(t.status)),
    linkDead ? null : h("p", { class: "note ticket-link-note" }, LINK_NOTE),
    allTickets());
}

const allTickets = () => focusKeyed(button("View all your tickets", openTicketList, "link ticket-all"), "ticket:all");

/** The top of a ticket about a selection: whether it went, what went, and the way to all of them. */
function selectionHead(d: Drawn, o: OpenTicket): (HTMLElement | null)[] {
  const s = o.selection!;
  if (o.ticket) {
    const sent = s.dropped ? "Yoke's support team has the text of what you selected, but not the picture, which couldn't be sent." : "Yoke's support team has this picture and the text of what you selected.";
    return [h("p", { class: "ticket-thanks", role: "status" }, "Thank you. ", sent), head(o.ticket, d.copy, o.link !== null, o.linkDead !== null), s.dropped ? null : d.picture];
  }
  if (s.made) return [h("p", { class: "ticket-error", role: "alert" }, ticketError(o) ?? ""), d.picture, allTickets()];
  const error = ticketError(o);
  const retry = focusKeyed(button(o.sending ? "Sending…" : error ? "Try again" : "Send", () => void sendSelection(), "btn primary ticket-retry"), "ticket:retry");
  retry.disabled = o.sending;
  return [
    o.sending || !error
      ? h("p", { class: "note", role: "status" }, o.sending ? "Sending this picture and the text of what you selected to Yoke's support team…" : "This picture and the text of what you selected go to Yoke's support team once you're signed in.")
      : h("p", { class: "ticket-error", role: "alert" }, `Not sent. ${error}`),
    d.picture,
    h("div", { class: "ticket-actions" }, retry),
  ];
}

interface Drawn {
  open: OpenTicket;
  /** The press it was last opened by, and what the box was given for it. */
  asked: number;
  prefill: string;
  /** The task open beside the chat at that press: one opened later takes the column. */
  over: object | null;
  note: HTMLElement;
  panel: HTMLElement;
  top: HTMLElement;
  /** One for as long as the ticket is open, so a redraw doesn't take back its "Copied". */
  copy: HTMLElement;
  /** The selection as sent, for a ticket about one. */
  picture: HTMLElement | null;
  list: HTMLElement;
  form: HTMLElement;
  box: HTMLTextAreaElement;
  send: HTMLButtonElement;
  error: HTMLElement;
  count: number;
  /** The list showed over it at the last draw. */
  covered: boolean;
}
let drawn: Drawn | null = null;

/** The caret goes after the words the box starts with, so the person carries on from them. */
function toBox(box: HTMLTextAreaElement) {
  queueMicrotask(() => {
    if (!box.isConnected) return;
    box.focus();
    box.selectionStart = box.selectionEnd = box.value.length;
  });
}

function make(p: Project, o: OpenTicket): Drawn {
  const box = h("textarea", { class: "ticket-box", rows: "4", "aria-label": "Message to Yoke's support" }) as HTMLTextAreaElement;
  box.value = o.ticket ? o.draft : o.draft || o.prefill;
  box.addEventListener("input", () => void (o.draft = box.value));
  const error = h("p", { class: "ticket-error", role: "alert" });
  error.hidden = true;
  const note = h("p", { class: "note ticket-asked", role: "status" });
  note.hidden = true;
  const top = h("div", { class: "ticket-top" });
  const list = h("ol", { class: "ticket-lines", "aria-live": "polite" });
  const go = () => {
    const text = box.value;
    note.hidden = true;
    void sendTicket(text).then((ok) => {
      // Only the words that went are cleared: anything typed while sending stays.
      // The box is another one by then when the person went to a second ticket and back.
      const now = drawn?.open === o ? drawn.box : box;
      if (ok && now.value === text) now.value = "";
    });
  };
  const send = button("Send", go, "btn primary ticket-send");
  box.addEventListener("keydown", (e) => {
    if (sendsNow(e)) {
      e.preventDefault();
      go();
    }
  });
  const form = h("div", { class: "ticket-compose" }, note, box, sendKeyHint(), h("div", { class: "ticket-actions" }, error, send));
  const panel = sidePanel({ name: "ticket", label: "Support ticket", kicker: "Yoke support", icon: LifeBuoy, title: "New ticket", onClose: closeTicket }, top, list, form);
  panel.classList.add("ticket-panel");
  if (!o.selection) toBox(box);
  const picture = o.selection && h("img", { class: "ticket-picture", src: o.selection.picture, alt: "The part of the window you selected" });
  return { open: o, asked: o.asked, prefill: o.prefill, over: chatTaskRequest(p.id), note, panel, top, copy: copyLink(o), picture, list, form, box, send, error, count: -1, covered: false };
}

/** Create ticket, or a member of support, was picked while this panel was open: the box takes the
 *  new words unless it holds the person's own or a ticket is already open, which the panel says. */
function askedAgain(d: Drawn, o: OpenTicket, project: string) {
  d.asked = o.asked;
  d.over = chatTaskRequest(project);
  const untouched = !o.ticket && !o.sending && (d.box.value === d.prefill || !d.box.value.trim());
  if (untouched) {
    d.box.value = o.prefill;
    o.draft = "";
    d.prefill = o.prefill;
  }
  d.note.hidden = untouched || o.sending;
  toBox(d.box);
}

/** The ticket open in project `p`, if there is one. A task opened after it takes the column until
 *  that task closes. */
export function ticketPanel(p: Project): HTMLElement | null {
  const o = openTicket();
  if (!o || o.project !== p.id) {
    if (!o) drawn = null;
    return null;
  }
  if (drawn?.open !== o) drawn = make(p, o);
  const d = drawn;
  if (d.asked !== o.asked) askedAgain(d, o, p.id);
  const task = chatTaskRequest(p.id);
  if (task !== null && task !== d.over) return null;
  const all = ticketList();
  if (all) {
    d.covered = true;
    return ticketListPanel(all);
  }
  if (d.covered) {
    d.covered = false;
    toBox(d.box);
  }
  const t = o.ticket;
  const title = d.panel.querySelector<HTMLElement>(".side-panel-head h3");
  if (title) title.textContent = t ? t.subject : "New ticket";
  d.form.hidden = o.selection !== null && !t;
  if (o.selection) d.top.replaceChildren(...selectionHead(d, o).filter((e) => e !== null));
  else d.top.replaceChildren(t ? head(t, d.copy, o.link !== null, o.linkDead !== null) : h("p", { class: "note ticket-who-reads" }, WHO_READS));
  if (o.unread && !o.readError && !o.linkDead) d.top.append(h("p", { class: "note", role: "status" }, connectionsRunning() ? "Loading this ticket…" : "Everything is stopped. Resume to read this ticket."));
  const messages = t?.messages ?? [];
  d.list.replaceChildren(...messages.map(line));
  d.box.placeholder = t ? (o.selection && messages.length < 2 ? "Add a comment (optional)" : "Answer support") : "";
  d.send.disabled = o.sending;
  d.send.textContent = o.sending ? "Sending…" : t ? "Send" : "Create ticket";
  const error = ticketError(o);
  d.note.textContent = t
    ? `Ticket #${t.number} is open here. To start another, ${o.linkDead ? "" : "copy its link, then "}close this panel.`
    : "Your draft is still here. To start over, close this panel.";
  d.error.textContent = error ?? "";
  d.error.hidden = !error;
  // Only a new message scrolls to the newest, so a redraw never pulls someone reading back down. So
  // does coming back to the page, where taking the panel off it left the list at its oldest.
  if (messages.length !== d.count || !d.panel.isConnected) {
    d.count = messages.length;
    queueMicrotask(() => {
      const body = d.list.parentElement;
      // A selection's ticket just made opens on its thanks, not on the words Yoke wrote for it.
      if (body) body.scrollTop = o.selection && d.count < 2 ? 0 : body.scrollHeight;
    });
  }
  return d.panel;
}
