// A two-person conversation in a project, beside its view: the messages, whether each of yours
// arrived, and a box to write the next. Only the two people see it; no agent ever does.
import { MessageCircle } from "lucide";
import { button, h } from "../dom";
import { closeDm, dmName, dmOpen, markDmRead, openThread, resendDm, sendDm } from "../dm";
import { deliveryOf, firstSend, readUpTo, type DmMessage } from "../dmLogic";
import type { Project } from "../logic";
import { sidePanel } from "./sidePanel";

export const NO_RECALL = "Only you two see this conversation, and no agent does. A message you send can't be recalled.";

interface Drawn {
  key: string;
  panel: HTMLElement;
  list: HTMLElement;
  box: HTMLTextAreaElement;
  send: HTMLButtonElement;
  notice: HTMLElement;
  error: HTMLElement;
  /** What was marked read, so a redraw doesn't mark it again. */
  read: number;
  sending: boolean;
}

let drawn: Drawn | null = null;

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
    status ? h("div", { class: `dm-status muted${m.delivered ? "" : " pending"}` }, status, again ? " · " : null, again) : null);
}

function showError(d: Drawn, e: string | null) {
  d.error.textContent = e ?? "";
  d.error.hidden = !e;
}

function make(p: Project, other: string, name: string): Drawn {
  const box = h("textarea", { class: "dm-box", rows: "3", placeholder: `Message ${name}`, "aria-label": `Message to ${name}` }) as HTMLTextAreaElement;
  const list = h("ol", { class: "dm-lines", "aria-live": "polite" });
  const notice = h("p", { class: "note dm-notice" }, NO_RECALL);
  const error = h("p", { class: "dm-error", role: "alert" });
  error.hidden = true;
  const d: Drawn = { key: `${p.id}|${other}`, panel: null as unknown as HTMLElement, list, box, send: null as unknown as HTMLButtonElement, notice, error, read: 0, sending: false };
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
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      go();
    }
  });
  const form = h("div", { class: "dm-compose" }, notice, box, h("div", { class: "dm-actions" }, error, d.send));
  d.panel = sidePanel({ name: "dm", label: `Conversation with ${name}`, kicker: "Direct message", icon: MessageCircle, title: name, onClose: closeDm }, list, form);
  d.panel.classList.add("dm-panel");
  return d;
}

/** The open conversation in project `p`, if there is one. */
export function dmPanel(p: Project): HTMLElement | null {
  const other = dmOpen(p.id);
  if (!other) {
    drawn = null;
    return null;
  }
  const name = dmName(p.id, other);
  if (drawn?.key !== `${p.id}|${other}`) drawn = make(p, other, name);
  const d = drawn;
  const t = openThread();
  const me = t?.got?.me ?? null;
  const messages = t?.got?.messages ?? [];
  d.notice.hidden = !firstSend(messages, me);
  if (t?.error && !t.got) showError(d, t.error);
  d.list.replaceChildren(...(messages.length
    ? messages.map((m) => line(m, me, name, d))
    : [h("li", { class: "note" }, t ? `No messages with ${name} yet.` : "Loading…")]));
  queueMicrotask(() => { d.list.parentElement!.scrollTop = d.list.parentElement!.scrollHeight; });
  // On screen and in front is read; a window in the background leaves it unread.
  const visible = typeof document === "undefined" || (document.visibilityState === "visible" && document.hasFocus());
  const upTo = visible ? readUpTo(messages, me, d.read) : null;
  if (upTo !== null) {
    d.read = upTo;
    void markDmRead(upTo);
  }
  return d.panel;
}
