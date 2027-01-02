// A conversation with one or more people in a project, beside its view: the messages, whether each of
// yours arrived, and a box to write the next. Only its people see it; no agent ever does.
import { sendKeyHint, sendsNow } from "../sendKey";
import { MessageCircle, Users } from "lucide";
import { render } from "../app";
import { button, h } from "../dom";
import { settingsInFront } from "../settingsFront";
import { closeDm, dmDeleted, dmGroupPeople, dmName, dmOpen, forgetDm, markDmRead, moveDms, openThread, resendDm, sendDm, unforgetDm } from "../dm";
import { deliveryOf, firstSend, groupDeliveryOf, isGroupDm, peopleList, readUpTo, type DmMessage } from "../dmLogic";
import type { Project } from "../logic";
import { openViewer } from "./attachmentViewer";
import { toPerson } from "../sendDm";
import { signedInPerson } from "../signin";
import { whenKnown } from "../supportDm";
import { sidePanel } from "./sidePanel";
import { syncTo } from "./toRow";

export const NO_RECALL = "Only you two see this conversation, and no agent does. A message you send can't be recalled.";

export const GROUP_NO_RECALL = "Only the people in this conversation see it, and no agent does. A message you send can't be recalled.";

interface Drawn {
  key: string;
  /** Several people share it. */
  group: boolean;
  /** Who is in it, under the head of one with several people. */
  who: HTMLElement;
  /** Whose words the box holds, for `unsent`. */
  draft: string;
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

/** Words typed and not sent in a conversation no longer drawn, by account and conversation, with why
 *  their send failed if it did: they are back in the box when it opens again. */
const unsent = new Map<string, { words: string; error: string | null }>();
const draftOf = (key: string) => `${signedInPerson()?.user_id ?? ""}|${key}`;

/** Keep what `d`'s box holds, unless it is on its way: then once it is known to have failed. */
function keepWords(d: Drawn, error: string | null = null) {
  if (d.sending || !d.box.value.trim()) return;
  const had = unsent.get(d.draft);
  unsent.set(d.draft, { words: had ? `${d.box.value}\n\n${had.words}` : d.box.value, error: error ?? had?.error ?? null });
}

/** Put kept words back in `d`'s box, before any typed there since. */
function restoreWords(d: Drawn) {
  const kept = unsent.get(d.draft);
  if (!kept || d.sending) return;
  unsent.delete(d.draft);
  d.box.value = d.box.value.trim() ? `${kept.words}\n\n${d.box.value}` : kept.words;
  if (kept.error) showError(d, kept.error);
}

/** Panels with a message on its way, drawn or not. */
const onTheWay = new Set<Drawn>();

// Words typed before anyone was known, filed under no account ("|project|person").
whenKnown((account) => {
  for (const d of new Set([...onTheWay, ...(drawn ? [drawn] : [])])) if (d.draft.startsWith("|")) d.draft = account + d.draft;
  for (const [k, kept] of [...unsent]) {
    if (!k.startsWith("|")) continue;
    unsent.delete(k);
    const had = unsent.get(account + k);
    unsent.set(account + k, had ? { words: `${had.words}\n\n${kept.words}`, error: had.error ?? kept.error } : kept);
  }
});

/** Project `from` goes by `to` from now on, as when its host moved it to a new room: the conversation
 *  open there goes on in the same box, and words not sent in any of its conversations go along. */
export function followDms(from: string, to: string) {
  moveDms(from, to);
  const moved = (key: string) => (key.startsWith(`${from}|`) ? to + key.slice(from.length) : key);
  for (const d of new Set([...onTheWay, ...(drawn ? [drawn] : [])])) {
    const key = moved(d.key);
    if (key === d.key) continue;
    d.draft = d.draft.slice(0, -d.key.length) + key;
    d.key = key;
  }
  for (const [k, kept] of [...unsent]) {
    const account = k.slice(0, k.indexOf("|") + 1);
    const key = account + moved(k.slice(account.length));
    if (key === k) continue;
    unsent.delete(k);
    const had = unsent.get(key);
    unsent.set(key, had ? { words: `${had.words}\n\n${kept.words}`, error: had.error ?? kept.error } : kept);
  }
}

function time(at: number): string {
  return new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** One message; `name` says who a member id is. Without `d`, the panel it is in, a message that didn't
 *  arrive isn't offered again. */
export function dmLine(m: DmMessage, me: string | null, name: (member: string) => string, d?: Drawn): HTMLElement {
  const mine = m.from === me;
  const several = isGroupDm(m.to) ? groupDeliveryOf(m, me, name) : null;
  const status = several?.said ?? deliveryOf(m, me);
  const unconfirmed = !several && status === "Delivered, but the picture isn't confirmed";
  const again = d && (several?.again || unconfirmed || status === "Not delivered yet")
    ? button("Send again", () => void resendDm(m.id).then((e) => showError(d, e)), "link dm-again")
    : null;
  return h("li", { class: `dm-line${mine ? " mine" : ""}`, "data-dm": m.id },
    h("div", { class: "dm-who muted" }, mine ? "You" : name(m.from), ", ", time(m.when)),
    h("div", { class: "dm-text" }, m.text),
    m.picture ? picture(m, m.picture) : null,
    status ? h("div", { class: "dm-status muted" }, status, unconfirmed ? ". If they don't see it, they need to update Yoke; then send it again." : null, again ? (unconfirmed ? " " : " · ") : null, again) : null);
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
  d.forget.title = forgetTitle(d);
}

const forgetTitle = (d: Drawn) => `Delete this conversation from this Mac. ${d.group ? "The others keep" : `${d.name} keeps`} theirs.`;

function make(p: Project, other: string, name: string): Drawn {
  const box = h("textarea", { class: "dm-box", rows: "3", placeholder: `Message ${name}`, "aria-label": `Message to ${name}` }) as HTMLTextAreaElement;
  const list = h("ol", { class: "dm-lines", "aria-live": "polite" });
  const group = !!dmGroupPeople(p.id, other);
  const notice = h("p", { class: "note dm-notice" }, group ? GROUP_NO_RECALL : NO_RECALL);
  const who = h("p", { class: "note dm-people" });
  const error = h("p", { class: "dm-error", role: "alert" });
  error.hidden = true;
  const key = `${p.id}|${other}`;
  const d: Drawn = { key, group, who, draft: draftOf(key), panel: null as unknown as HTMLElement, title: null as unknown as HTMLElement, list, box, send: null as unknown as HTMLButtonElement, forget: null as unknown as HTMLButtonElement, notice, error, read: 0, reading: false, retryAt: 0, sending: false, count: -1, name, readError: false };
  const go = () => {
    const text = box.value.trim();
    if (!text || d.sending) return;
    d.sending = true;
    onTheWay.add(d);
    d.send.disabled = true;
    void sendDm(text).then((e) => {
      d.sending = false;
      onTheWay.delete(d);
      d.send.disabled = false;
      showError(d, e);
      // Words typed while it was on its way stay.
      if (!e && box.value.trim() === text) box.value = "";
      if (drawn !== d) {
        keepWords(d, e);
        render();
      }
    });
  };
  d.send = button("Send", go, "btn primary dm-send");
  d.forget = button("Delete my copy", () => void forgetDm().then((e) => showError(d, e)), "link dm-forget");
  d.forget.title = forgetTitle(d);
  box.addEventListener("keydown", (e) => {
    if (sendsNow(e)) {
      e.preventDefault();
      go();
    }
  });
  const form = h("div", { class: "dm-compose" }, notice, box, sendKeyHint(), h("div", { class: "dm-actions" }, d.forget, error, d.send));
  d.panel = sidePanel({ name: "dm", label: `Conversation with ${name}`, kicker: "Direct message", icon: group ? Users : MessageCircle, title: name, onClose: closeDm }, ...(group ? [who] : []), list, form);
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
    if (drawn) keepWords(drawn);
    drawn = null;
    return null;
  }
  const name = dmName(p.id, other);
  const key = `${p.id}|${other}`;
  // One drawn before anyone was known is the signed-in person's own once they are.
  if (drawn?.draft === `|${drawn?.key}`) drawn.draft = draftOf(drawn.key);
  if (drawn?.key !== key || drawn.draft !== draftOf(key)) {
    if (drawn) keepWords(drawn);
    drawn = make(p, other, name);
  }
  const d = drawn;
  restoreWords(d);
  nameIt(d, name);
  const t = openThread();
  const me = t?.got?.me ?? null;
  const messages = t?.got?.messages ?? [];
  d.notice.hidden = !firstSend(messages, me);
  // A failed read shows until a read works; a send's error stays until the next send.
  if (t?.error && !t.got) showError(d, t.error, true);
  else if (d.readError) showError(d, null);
  if (d.group) d.who.textContent = `You, ${peopleList((dmGroupPeople(p.id, other) ?? []).map((id) => dmName(p.id, id)))}`;
  syncTo(d.panel, toPerson(p.id, other));
  d.forget.hidden = !messages.length;
  const gone = dmDeleted(p.id, other)
    ? h("li", { class: "note dm-deleted", role: "status" }, `Deleted your copy of this conversation. ${d.group ? "The others still have" : `${name} still has`} theirs. `,
      button("Undo", () => void unforgetDm().then((e) => showError(d, e)), "link dm-undo"))
    : null;
  d.list.replaceChildren(...(gone ? [gone] : []), ...(messages.length
    ? messages.map((m) => dmLine(m, me, (id) => dmName(p.id, id), d))
    : gone ? [] : [h("li", { class: "note" }, t ? d.group ? "No messages here." : `No messages with ${name} yet.` : "Loading…")]));
  // Only a new message scrolls to the newest, so a redraw never pulls someone reading back down. So
  // does coming back to the page, where taking the panel off it left the list at its oldest.
  if (messages.length !== d.count || !d.panel.isConnected) {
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
