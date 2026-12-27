// A two-person conversation in a project, beside its view: the messages, whether each of yours
// arrived, and a box to write the next. Only the two people see it; no agent ever does.
import { MessageCircle } from "lucide";
import { render } from "../app";
import { button, h } from "../dom";
import { settingsInFront } from "../settingsFront";
import { closeDm, dmDeleted, dmName, dmOpen, forgetDm, markDmRead, openThread, resendDm, sendDm, unforgetDm } from "../dm";
import { deliveryOf, firstSend, readUpTo, type DmMessage } from "../dmLogic";
import type { Project } from "../logic";
import { openViewer } from "./attachmentViewer";
import { sidePanel } from "./sidePanel";

export const NO_RECALL = "Only you two see this conversation, and no agent does. A message you send can't be recalled.";

interface Drawn {
  key: string;
  panel: HTMLElement;
  title: HTMLElement;
  list: HTMLElement;
  box: HTMLTextAreaElement;
  send: HTMLButtonElement;
  /** Delete my copy: shown while there is a conversation to delete. */
  forget: HTMLButtonElement;
  notice: HTMLElement;
  error: HTMLElement;
  /** What was marked read, so a redraw doesn't mark it again. */
  read: number;
  /** A mark that is on its way. */
  reading: boolean;
  /** After a mark that wasn't saved: no new try before this time. */
  retryAt: number;
  sending: boolean;
  /** How many messages were drawn: more scrolls to the newest. */
  count: number;
  /** The name drawn in the head, placeholder and labels. */
  name: string;
  /** The error shown came from reading the conversation, not from a send. */
  readError: boolean;
}

let drawn: Drawn | null = null;
const RETRY_MS = 5000;

function time(at: number): string {
  return new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function line(m: DmMessage, me: string | null, name: string, d: Drawn): HTMLElement {
  const mine = m.from === me;
  const status = deliveryOf(m, me);
  const again = status === "Not delivered yet"
    ? button("Send again", () => void resendDm(m.id).then((e) => showError(d, e)), "link dm-again")
    : null;
  return h("li", { class: `dm-line${mine ? " mine" : ""}`, "data-dm": m.id },
    h("div", { class: "dm-who muted" }, mine ? "You" : name, ", ", time(m.when)),
    h("div", { class: "dm-text" }, m.text),
    m.picture ? picture(m, m.picture) : null,
    status ? h("div", { class: "dm-status muted" }, status, again ? " · " : null, again) : null);
}

function picture(m: DmMessage, src: string): HTMLElement {
  const open: HTMLButtonElement = button([h("img", { src, alt: m.text })], () => openViewer({ name: m.text, picture: src }, () => (open.isConnected ? open : document.querySelector<HTMLElement>(`.dm-line[data-dm="${CSS.escape(m.id)}"] .dm-picture`))), "dm-picture");
  open.setAttribute("aria-label", `Open picture: ${m.text}`);
  return open;
}

function showError(d: Drawn, e: string | null, fromRead = false) {
  d.error.textContent = e ?? "";
  d.error.hidden = !e;
  d.readError = !!e && fromRead;
}

function nameIt(d: Drawn, name: string) {
  if (d.name === name) return;
  d.name = name;
  d.title.textContent = name;
  d.panel.setAttribute("aria-label", `Conversation with ${name}`);
  d.box.placeholder = `Message ${name}`;
  d.box.setAttribute("aria-label", `Message to ${name}`);
  d.forget.title = `Delete this conversation from this Mac. ${name} keeps theirs.`;
}

function make(p: Project, other: string, name: string): Drawn {
  const box = h("textarea", { class: "dm-box", rows: "3", placeholder: `Message ${name}`, "aria-label": `Message to ${name}` }) as HTMLTextAreaElement;
  const list = h("ol", { class: "dm-lines", "aria-live": "polite" });
  const notice = h("p", { class: "note dm-notice" }, NO_RECALL);
  const error = h("p", { class: "dm-error", role: "alert" });
  error.hidden = true;
  const d: Drawn = { key: `${p.id}|${other}`, panel: null as unknown as HTMLElement, title: null as unknown as HTMLElement, list, box, send: null as unknown as HTMLButtonElement, forget: null as unknown as HTMLButtonElement, notice, error, read: 0, reading: false, retryAt: 0, sending: false, count: -1, name, readError: false };
  const go = () => {
    const text = box.value.trim();
    if (!text || d.sending) return;
    d.sending = true;
    d.send.disabled = true;
    void sendDm(text).then((e) => {
      d.sending = false;
      d.send.disabled = false;
      showError(d, e);
      if (!e) box.value = "";
    });
  };
  d.send = button("Send", go, "btn primary dm-send");
  d.forget = button("Delete my copy", () => void forgetDm().then((e) => showError(d, e)), "link dm-forget");
  d.forget.title = `Delete this conversation from this Mac. ${name} keeps theirs.`;
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      go();
    }
  });
  const form = h("div", { class: "dm-compose" }, notice, box, h("div", { class: "dm-actions" }, d.forget, error, d.send));
  d.panel = sidePanel({ name: "dm", label: `Conversation with ${name}`, kicker: "Direct message", icon: MessageCircle, title: name, onClose: closeDm }, list, form);
  d.panel.classList.add("dm-panel");
  d.title = d.panel.querySelector<HTMLElement>(".side-panel-head h3") ?? h("h3");
  return d;
}

/** The open conversation in project `p`, if there is one. Under a channel's settings it isn't drawn:
 *  drawing it marks it read. */
export function dmPanel(p: Project): HTMLElement | null {
  if (settingsInFront(p.id)) return null;
  const other = dmOpen(p.id);
  if (!other) {
    drawn = null;
    return null;
  }
  const name = dmName(p.id, other);
  if (drawn?.key !== `${p.id}|${other}`) drawn = make(p, other, name);
  const d = drawn;
  nameIt(d, name);
  const t = openThread();
  const me = t?.got?.me ?? null;
  const messages = t?.got?.messages ?? [];
  d.notice.hidden = !firstSend(messages, me);
  // A failed read shows until a read works; a send's error stays until the next send.
  if (t?.error && !t.got) showError(d, t.error, true);
  else if (d.readError) showError(d, null);
  d.forget.hidden = !messages.length;
  const gone = dmDeleted(p.id, other)
    ? h("li", { class: "note dm-deleted", role: "status" }, `Deleted your copy of this conversation. ${name} still has theirs. `,
      button("Undo", () => void unforgetDm().then((e) => showError(d, e)), "link dm-undo"))
    : null;
  d.list.replaceChildren(...(gone ? [gone] : []), ...(messages.length
    ? messages.map((m) => line(m, me, name, d))
    : gone ? [] : [h("li", { class: "note" }, t ? `No messages with ${name} yet.` : "Loading…")]));
  // Only a new message scrolls to the newest, so a redraw never pulls someone reading back down.
  if (messages.length !== d.count) {
    d.count = messages.length;
    queueMicrotask(() => {
      const body = d.list.parentElement;
      if (!body) return;
      const newest = () => void (body.scrollTop = body.scrollHeight);
      newest();
      // A picture has no height until it loads.
      for (const pic of d.list.querySelectorAll<HTMLImageElement>(".dm-picture img")) if (!pic.complete) pic.addEventListener("load", newest, { once: true });
    });
  }
  // On screen and in front is read; a window in the background leaves it unread.
  const visible = typeof document === "undefined" || (document.visibilityState === "visible" && document.hasFocus());
  const upTo = visible && !d.reading && Date.now() >= d.retryAt ? readUpTo(messages, me, d.read) : null;
  if (upTo !== null) {
    d.reading = true;
    void markDmRead(upTo).catch(() => false).then((ok) => {
      d.reading = false;
      if (ok) {
        d.read = Math.max(d.read, upTo);
        return;
      }
      // Tried again every few seconds while the panel is open, so a mark that keeps failing
      // doesn't spin. The timer lifts the wait itself: it may fire a little early.
      d.retryAt = Date.now() + RETRY_MS;
      setTimeout(() => {
        d.retryAt = 0;
        if (drawn === d) render();
      }, RETRY_MS);
    });
  }
  return d.panel;
}
