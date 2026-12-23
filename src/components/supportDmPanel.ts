// A conversation with Yoke's customer success group, beside any project: who the other person is,
// the messages, and a box to write the next. yoke.is keeps it and can read it, which the panel says.
import { MessageCircle } from "lucide";
import { render, state } from "../app";
import { button, h } from "../dom";
import { blockSupport, closeSupport, markSupportRead, openConversation, sendSupport, supportAccount, supportOpen, supportReadError } from "../supportDm";
import { closeDm } from "../dm";
import { putSettingsBehind, settingsInFront } from "../settingsFront";
import { hideAgentChatLog } from "./agentChatLogPanel";
import { closeAgentPanel } from "./agentPanel";
import { closePersonPanel } from "./personPanel";
import type { SupportConversation, SupportMessage } from "../supportDmLogic";
import { sidePanel } from "./sidePanel";

export const SITE_READS = "yoke.is keeps this conversation and can read it: unlike messages in a shared project, it isn't sealed. No agent sees it, and a message you send can't be recalled.";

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
}
let drawn: Drawn | null = null;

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
  const d: Drawn = { key, panel: null as unknown as HTMLElement, card: h("div", { class: "support-dm-card" }), list: h("ol", { class: "dm-lines support-dm-lines", "aria-live": "polite" }), box, send: null as unknown as HTMLButtonElement, error, count: -1, cardOf: "", lines: new Map() };
  const go = () => {
    const text = box.value.trim();
    if (!text || d.send.disabled) return;
    d.send.disabled = true;
    void sendSupport(text).then((e) => {
      // Words typed while it was on its way stay.
      if (!e && drawn === d && box.value.trim() === text) box.value = "";
      render();
    });
  };
  d.send = button("Send", go, "btn primary support-dm-send");
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      go();
    }
  });
  const notice = h("p", { class: "note dm-notice support-dm-notice" }, SITE_READS);
  const form = h("div", { class: "dm-compose support-dm-compose" }, notice, box, h("div", { class: "dm-actions" }, error, d.send));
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

/** The open conversation with the Yoke team, beside whichever project is on screen. Under a channel's
 *  settings it isn't drawn: drawing it marks it read. */
export function supportDmPanel(): HTMLElement | null {
  if (state.selected && settingsInFront(state.selected)) return null;
  const o = supportOpen();
  if (!o) {
    drawn = null;
    return null;
  }
  const c = openConversation();
  // Tied to the account, so one person's unsent words never show for the next.
  const key = `${supportAccount()}:${c ? `c${c.id}` : o.to ? `to${o.to.handle}` : "finding"}`;
  // The same panel, with what is typed in it, only while it is the same conversation: found once the
  // team list came, or made by the site on the first send to that member, or in place of one it deleted.
  const mine = (k: string) => `${supportAccount()}:${k}`;
  // One drawn before anyone was known is the signed-in person's own once they are.
  if (drawn?.key.startsWith("null:") && supportAccount()) drawn.key = mine(drawn.key.slice("null:".length));
  const same = drawn && (drawn.key === key || drawn.key === mine("finding") && o.to !== null
    || (o.replaced !== undefined && drawn.key === mine(`c${o.replaced}`))
    || (drawn.key === mine(`to${o.to?.handle}`) && c?.as === "user" && c.with.handle === o.to?.handle));
  if (!same) drawn = make(key, o.prefill);
  const d = drawn!;
  d.key = key;
  const name = c?.with.name ?? o.to?.name ?? "";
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
  if (!messages.length && name) lines.set(name, d.lines.get(name) ?? h("li", { class: "note" }, `No messages with ${name} yet.`));
  d.lines = lines;
  for (const li of [...d.list.children]) if (![...lines.values()].includes(li as HTMLElement)) li.remove();
  [...lines.values()].forEach((li, at) => { if (d.list.children[at] !== li) d.list.insertBefore(li, d.list.children[at] ?? null); });
  const error = o.error ?? supportReadError();
  d.error.textContent = error ?? "";
  d.error.hidden = !error;
  // Nobody to write to yet, or a send on its way.
  d.send.disabled = !name || o.sending;
  // On screen and in front is read; a window in the background leaves it unread.
  const visible = typeof document === "undefined" || (document.visibilityState === "visible" && document.hasFocus());
  if (c && visible) markSupportRead(c.id);
  if (messages.length !== d.count) {
    d.count = messages.length;
    queueMicrotask(() => {
      const body = d.list.parentElement;
      if (body) body.scrollTop = body.scrollHeight;
    });
  }
  return d.panel;
}
