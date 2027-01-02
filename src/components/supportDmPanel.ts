// A conversation with Yoke's customer success group, beside any project: who the other person is,
// the messages, and a box to write the next. yoke.is keeps it and can read it, which the privacy page
// (yoke.is/docs/privacy) says, not the panel.
import { sendKeyHint, sendsNow } from "../sendKey";
import { MessageCircle } from "lucide";
import { render, state } from "../app";
import { button, h } from "../dom";
import { blockSupport, closeSupport, isFounder, markSupportRead, openConversation, sendSupport, supportAccount, supportOpen, supportReadError, whenKnown } from "../supportDm";
import { closeDm } from "../dm";
import { putSettingsBehind, settingsInFront } from "../settingsFront";
import { hideAgentChatLog } from "./agentChatLogPanel";
import { closeAgentPanel } from "./agentPanel";
import { closePersonPanel } from "./personPanel";
import { founderOf, type SupportConversation, type SupportMessage } from "../supportDmLogic";
import { FINDING, toTeam } from "../sendDm";
import { selfOpen } from "../selfDm";
import { spelled } from "../spelledName";
import { selfDmPanel } from "./selfDmPanel";
import { sidePanel } from "./sidePanel";
import { syncTo } from "./toRow";

interface Drawn {
  key: string;
  panel: HTMLElement;
  card: HTMLElement;
  list: HTMLElement;
  box: HTMLTextAreaElement;
  send: HTMLButtonElement;
  error: HTMLElement;
  count: number;
  /** What the card was built from, and the list's lines by what each was built from. */
  cardOf: string;
  lines: Map<string, HTMLElement>;
  /** What the box started with, and whose words it holds (`unsent`'s key), set at each draw. */
  start: string;
  draft: string;
  sending: boolean;
}
let drawn: Drawn | null = null;

/** Words typed and not sent in a conversation no longer drawn, by account and person, with why
 *  their send failed if it did: they are back in the box when it opens again. */
const unsent = new Map<string, { words: string; error: string | null }>();

/** Keep what `d`'s box holds. A send on its way keeps its own words, once it is known to have failed. */
function keepWords(d: Drawn, error: string | null = null) {
  if (d.sending || !d.box.value.trim() || d.box.value === d.start) return;
  // Others may be waiting already: written since a send that only now failed, or the other way round.
  const had = unsent.get(d.draft);
  unsent.set(d.draft, { words: had ? `${d.box.value}\n\n${had.words}` : d.box.value, error: error ?? had?.error ?? null });
}

/** The words kept as `draft`, which are then in a box and no longer kept. */
function takeWords(draft: string) {
  const kept = unsent.get(draft);
  unsent.delete(draft);
  return kept;
}

const NOBODY = "null:";
whenKnown((account) => {
  const own = (k: string) => (k.startsWith(NOBODY) ? `${account}:${k.slice(NOBODY.length)}` : k);
  if (drawn) [drawn.key, drawn.draft] = [own(drawn.key), own(drawn.draft)];
  for (const [k, kept] of [...unsent]) {
    if (!k.startsWith(NOBODY)) continue;
    unsent.delete(k);
    const had = unsent.get(own(k));
    unsent.set(own(k), had ? { words: `${had.words}\n\n${kept.words}`, error: had.error ?? kept.error } : kept);
  }
});

/** Put kept words back in `d`'s box, before any typed there since. Returns why their send failed. */
function restoreWords(d: Drawn): string | null {
  const kept = takeWords(d.draft);
  if (!kept) return null;
  const since = d.box.value === d.start ? "" : d.box.value;
  d.box.value = since.trim() ? `${kept.words}\n\n${since}` : kept.words;
  return kept.error;
}

function line(m: SupportMessage, name: string): HTMLElement {
  const mine = m.from === "me";
  const at = Date.parse(m.created_at);
  return h(
    "li",
    { class: `dm-line support-dm-line${mine ? " mine" : ""}` },
    h("span", { class: "dm-who muted" }, mine ? "You" : name, Number.isFinite(at) ? ` · ${new Date(at).toLocaleString()}` : ""),
    h("div", { class: "dm-text" }, m.body),
  );
}

/** Who the other person is: a member of the Yoke team, or someone who wrote to the team. */
function card(c: SupportConversation | null, name: string): HTMLElement[] {
  if (c?.as !== "member") return [h("p", { class: "support-dm-who" }, h("strong", {}, name), " is on the Yoke team.")];
  const block = button(c.blocked ? "Unblock" : "Block", () => void blockSupport(!c.blocked).then(() => render()), "link support-dm-block");
  block.title = c.blocked ? `Let ${name} message you again` : `Stop ${name}'s messages to you`;
  return [
    h("p", { class: "support-dm-who" }, h("strong", {}, name), " wrote to you on the Yoke team."),
    // A writer's name is whatever they set on their account, "(Yoke staff)" included; members' are set by an admin.
    h("p", { class: "support-dm-who muted support-dm-unchecked" }, "That's the name on their account, which they chose: Yoke doesn't check it."),
    h("p", { class: "support-dm-who muted" }, c.blocked ? `You blocked ${name}: their new messages don't reach you. ` : "", block),
  ];
}

function make(key: string, prefill: string): Drawn {
  const box = h("textarea", { class: "dm-box support-dm-box", rows: "3" }) as HTMLTextAreaElement;
  box.value = prefill;
  const error = h("p", { class: "dm-error support-dm-error", role: "alert" });
  error.hidden = true;
  const d: Drawn = { key, panel: null as unknown as HTMLElement, card: h("div", { class: "support-dm-card" }), list: h("ol", { class: "dm-lines support-dm-lines", "aria-live": "polite" }), box, send: null as unknown as HTMLButtonElement, error, count: -1, cardOf: "", lines: new Map(), start: prefill, draft: "", sending: false };
  const go = () => {
    const text = box.value.trim();
    if (!text || d.send.disabled) return;
    d.send.disabled = true;
    d.sending = true;
    void sendSupport(text).then((e) => {
      d.sending = false;
      // Words typed while it was on its way stay.
      if (!e && box.value.trim() === text) box.value = "";
      if (drawn !== d) {
        // Sent as it started, a failed one is still the person's to send again.
        if (e) d.start = "";
        keepWords(d, e);
      }
      render();
    });
  };
  d.send = button("Send", go, "btn primary support-dm-send");
  box.addEventListener("keydown", (e) => {
    if (sendsNow(e)) {
      e.preventDefault();
      go();
    }
  });
  const form = h("div", { class: "dm-compose support-dm-compose" }, box, sendKeyHint(), h("div", { class: "dm-actions" }, error, d.send));
  d.panel = sidePanel({ name: "support-dm", label: "Message to the Yoke team", kicker: "Yoke team", icon: MessageCircle, title: "", onClose: () => { closeSupport(); render(); } }, d.card, d.list, form);
  d.panel.classList.add("dm-panel", "support-dm-panel");
  return d;
}

/** Close the side panels that would stand in front of this one, before it opens, and put a channel's
 *  settings behind it. */
export function clearForSupport(): void {
  if (state.selected) putSettingsBehind(state.selected);
  hideAgentChatLog();
  closePersonPanel();
  closeDm();
  closeAgentPanel();
}

/** The open conversation with the Yoke team, or the person's notes to themselves, beside whichever
 *  project is on screen. Under a channel's settings it isn't drawn: drawing it marks it read. */
export function supportDmPanel(): HTMLElement | null {
  if (state.selected && settingsInFront(state.selected)) return null;
  const o = supportOpen();
  if (!o) {
    if (drawn) keepWords(drawn);
    drawn = null;
    const me = supportAccount();
    // The founder has no founder to write to: what they typed while the team was looked up is a note.
    const early = me && selfOpen() === me && isFounder() ? takeWords(`${me}:founder`) : null;
    return selfDmPanel(me, early?.words);
  }
  const c = openConversation();
  // Tied to the account, so one person's unsent words never show for the next.
  const key = `${supportAccount()}:${c ? `c${c.id}` : o.to ? `to${o.to.handle}` : "finding"}`;
  // What is typed while the team is looked up is for the founder, whom Help's words name.
  const with_ = c?.as === "user" ? c.with : c ? null : o.to;
  const founder = !!with_?.handle && founderOf([{ handle: with_.handle, name: with_.name }]) !== null;
  // The same panel, with what is typed in it, only while it is the same conversation: the founder's
  // once the team list came, made by the site on the first send to that member, or in place of one it
  // deleted.
  const mine = (k: string) => `${supportAccount()}:${k}`;
  const same = drawn && (drawn.key === key || drawn.key === mine("finding") && founder
    || (o.replaced !== undefined && drawn.key === mine(`c${o.replaced}`))
    || (drawn.key === mine(`to${o.to?.handle}`) && c?.as === "user" && c.with.handle === o.to?.handle));
  if (!same) {
    if (drawn) keepWords(drawn);
    drawn = make(key, o.prefill);
  }
  const d = drawn!;
  d.key = key;
  const to = c?.as === "user" ? c.with.handle : o.to?.handle;
  d.draft = mine(founder ? "founder" : to ? `to${to}` : c ? `c${c.id}` : o.conversation === null ? "founder" : `finding${o.conversation}`);
  // Not while a send from this box is out: once it goes, only its own words may leave the box.
  if (!d.sending) {
    const why = restoreWords(d);
    o.error ??= why;
  }
  const name = spelled(c?.with.name ?? o.to?.name ?? "");
  const title = d.panel.querySelector<HTMLElement>(".side-panel-head h3");
  if (title) title.textContent = name || "Finding the Yoke team…";
  d.panel.setAttribute("aria-label", name ? `Conversation with ${name}` : "Message to the Yoke team");
  d.box.placeholder = name ? `Message ${name}` : "";
  d.box.setAttribute("aria-label", name ? `Message to ${name}` : "Message to the Yoke team");
  const messages = c?.messages ?? [];
  // Only what changed is built again: a redraw or a new message then keeps the focus on Block and
  // the words selected in an older message, and only the new line is announced.
  const cardOf = JSON.stringify([name, c?.as, c?.blocked]);
  if (cardOf !== d.cardOf) {
    d.cardOf = cardOf;
    d.card.replaceChildren(...(name ? card(c, name) : []));
  }
  const lines = new Map<string, HTMLElement>();
  for (const m of messages) {
    const of = JSON.stringify([m, name]);
    lines.set(of, d.lines.get(of) ?? line(m, name));
  }
  // Someone who wrote to a member did so in this conversation: with nothing in it, yoke.is deleted it.
  const none = c?.as === "member" ? `yoke.is no longer keeps your messages with ${name}.` : `No messages with ${name} yet.`;
  if (!messages.length && name) lines.set(none, d.lines.get(none) ?? h("li", { class: "note" }, none));
  d.lines = lines;
  for (const li of [...d.list.children]) if (![...lines.values()].includes(li as HTMLElement)) li.remove();
  [...lines.values()].forEach((li, at) => { if (d.list.children[at] !== li) d.list.insertBefore(li, d.list.children[at] ?? null); });
  syncTo(d.panel, to ? toTeam(to) : name ? "" : FINDING);
  const error = o.error ?? supportReadError();
  d.error.textContent = error ?? "";
  d.error.hidden = !error;
  // Nobody to write to yet, or a send on its way.
  d.send.disabled = !name || o.sending;
  if (o.toBox) {
    o.toBox = false;
    queueMicrotask(() => {
      if (!d.box.isConnected) return;
      d.box.focus();
      d.box.selectionStart = d.box.selectionEnd = d.box.value.length;
    });
  }
  // On screen and in front is read; a window in the background leaves it unread.
  const visible = typeof document === "undefined" || (document.visibilityState === "visible" && document.hasFocus());
  if (c && visible) markSupportRead(c.id);
  // As in dmPanel.ts: a new message scrolls to the newest, and so does coming back to the page.
  if (messages.length !== d.count || !d.panel.isConnected) {
    d.count = messages.length;
    queueMicrotask(() => {
      const body = d.list.parentElement;
      if (body) body.scrollTop = body.scrollHeight;
    });
  }
  return d.panel;
}
