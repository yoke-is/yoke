// The chat popover a drag opens: the voice composer, anchored to the dragged
// rectangle, sending to the project's chief of staff with the selection's
// context block ahead of the text. Its exchange stays here: the main chat leaves it out, and
// opening the same selection again shows what was asked about it before.

import { SECRET_MARKER } from "../secretRedaction";
import { render, state } from "../app";
import { sentAttachments } from "../attachLogic";
import { chat, sendMessage, threadTurns } from "../chat";
import { channelGone, channelName, currentChannel, whereLine } from "../components/channelsPanel";
import { sentAttachmentStrip } from "../components/attachmentTile";
import { parkComposer, unparkComposer } from "../components/composer";
import { h } from "../dom";
import { reviewBadge } from "../components/reviewBadge";
import { markdown } from "../components/markdownView";
import type { Project } from "../logic";
import { chiefLabel, elapsed, OPENING_QUESTION, SLOW_MS, stripMarkers, type Turn } from "../thread";
import { HELP, isHelpTurn, pendingTicket, toHelp, withoutTicket } from "../help";
import { isGuestIn } from "../role";
import { SEND_FAILED } from "../voice/backend";
import { createVoiceComposer, type VoiceComposer } from "../voice/composer";
import { voicePrefs } from "../voicePrefs";
import type { Rect } from "./selection";
import { selectionTagLine } from "./tag";

export { OPENING_QUESTION };

/** Wide enough for the composer's controls in one row, Auto-send included (they need ~430 px). */
const WIDTH = 520;
const GAP = 8;
/** How long the opening question waits, so Esc right after the drag still sends nothing. */
export const OPENING_GRACE_MS = 1500;

export interface Popover {
  el: HTMLElement;
  /** Cancel: drop what's unsent and give the mic back to the main composer. */
  close(): Promise<void>;
}

/** `onClosed` runs once, however it closes. `asks`: the Concierge, or Help (who the Concierge then answers as). */
export function openPopover(p: Project, sel: Rect, block: string, onClosed: () => void, prepareOpening?: (text: string) => Promise<string>, subject: "selection" | "screenshot" = "selection", asks: "concierge" | "help" = "concierge"): Popover {
  const label = asks === "help" ? HELP : chiefLabel(p);
  const addressed = (text: string) => (asks === "help" ? toHelp(text) : text);
  // Opened over the chat, it asks in the channel on screen then, whose words the selection may hold.
  let channel: string | false = state.view === "chat" ? currentChannel(p.id) : false;
  const gone = () => (channel && channelGone(p.id, channel) ? channel : null);
  const thread = h("div", { class: "yk-pop-thread" });
  const where = h("div", { class: "words-for-slot" });
  const slot = h("div", { class: "yk-pop-composer" }, h("p", { class: "muted" }, "Getting the microphone…"));
  const closeBtn = h("button", { type: "button", class: "yk-pop-close", "aria-label": "Close" }, "×");
  const failed = h("p", { class: "muted", hidden: "" });
  const el = h(
    "div",
    { class: "yk-pop", role: "dialog", "aria-label": `Ask ${label} about the ${subject}` },
    h("div", { class: "yk-pop-head" }, h("b", {}, `Ask ${label} about`), closeBtn),
    selectionTagLine(block),
    h("p", { class: "muted", role: "status" }, prepareOpening ? `The ${subject === "screenshot" ? "screenshot" : "annotated image"} is included with the opening question.` : block.includes(SECRET_MARKER)
      ? "This selection contains [REDACTED SECRET] markers. Secret-looking strings are screened before sending; this screen may miss secrets."
      : "Selections are screened for secret-looking strings before sending. This screen may miss secrets."),
    thread,
    failed,
    where,
    slot,
  );
  place(el, sel);
  document.body.append(el);

  let vc: VoiceComposer | null = null;
  let restoreRoomHandler: typeof chat.onRoomConversation | undefined;
  const token = {};
  let closed = false;
  let shown = "";

  // The main view re-renders on its own schedule; this only redraws when its turns change.
  const mine = (): Turn[] => threadTurns(p.id).filter((t) => t.context === block);
  function refresh() {
    const turns = mine();
    const key = JSON.stringify(turns.map((t) => [t.id, t.replies.length, t.answered, t.cancelled]));
    if (key !== shown) {
      shown = key;
      thread.replaceChildren(...turns.map((t) => turnEl(p, t)));
      thread.hidden = turns.length === 0;
      thread.scrollTop = thread.scrollHeight;
    }
    showWhere();
    for (const c of thread.querySelectorAll<HTMLElement>("[data-since]")) c.textContent = elapsed(Date.now() - Number(c.dataset.since));
  }
  /** Its channel is gone: Send waits until the person chooses another. */
  function showWhere() {
    const was = gone();
    if (where.dataset.key === (was ?? "")) return;
    where.dataset.key = was ?? "";
    where.replaceChildren(...(was ? [whereLine(p.id, { channel: was, gone: true }, true, (to) => {
      channel = to;
      // Choosing sends nothing: not the opening question still waiting, nor a pause or a press before it.
      window.clearTimeout(openingTimer);
      vc?.controller.holdSend();
      showWhere();
      vc?.focus();
    })] : []));
    vc?.refresh();
  }
  const timer = window.setInterval(refresh, 500);
  refresh();

  closeBtn.addEventListener("click", () => void close());

  /** Asks in `to`, the channel this was for when the person pressed Send or opened it. */
  async function ask(text: string, to: string | false) {
    if (!state.projects.some((x) => x.id === p.id)) throw { kind: "send", message: "That project was removed from Yoke." };
    const was = to && (to !== channel || gone()) ? to : null;
    if (was) {
      showWhere();
      throw { kind: "send", message: `${channelName(p.id, was)} is gone, or you’re not in it any more.` };
    }
    if (await sendMessage(p, addressed(text), block, true, undefined, [], to)) {
      refresh();
      return;
    }
    // The composer's banner (or the line above it) says why; the main thread needn't as well.
    const message = chat.sendError.get(p.id) ?? SEND_FAILED;
    chat.sendError.delete(p.id);
    render();
    throw { kind: "send", message };
  }
  /** Asked about this selection before, and answered or still being answered: it shows here, so
   *  the opening question isn't sent again. Read when it would go, once the thread has loaded. */
  const askedBefore = () => !opening && !prepareOpening && mine().some((t) =>
    t.text === addressed(OPENING_QUESTION) && !t.cancelled && (t.answered || Date.now() - t.at < SLOW_MS));
  let opening: Promise<void> | null = null;
  const openingTimer = window.setTimeout(() => void openingQuestion(), OPENING_GRACE_MS);
  /** Sends the opening question once; a question typed in the grace waits for it, to keep their order. */
  function openingQuestion(): Promise<void> {
    window.clearTimeout(openingTimer);
    // Closed (Esc, ×) before it went: a send the closing flushes asks nothing.
    if (closed || askedBefore()) return Promise.resolve();
    opening ??= sendOpening().catch((e: { message?: string }) => {
      failed.textContent = `Couldn't ask “${OPENING_QUESTION}”: ${e.message ?? SEND_FAILED}`;
      failed.hidden = false;
    });
    return opening;
  }

  async function sendOpening() {
    const to = channel;
    const text = prepareOpening ? await prepareOpening(OPENING_QUESTION) : OPENING_QUESTION;
    if (!closed) await ask(text, to);
  }

  void (async () => {
    // One composer owns the mic and ⌘ at a time.
    await parkComposer(token);
    if (closed) return;
    vc = createVoiceComposer({
      placeholder: `Ask ${label} about this`,
      prefs: voicePrefs(() => p.id),
      thread: () => p.id,
      waits: () => gone() !== null,
      send: async (text) => {
        const to = channel;
        await openingQuestion();
        // Text a closing flushes (Esc, ×) is dropped on purpose: closing means send nothing.
        if (!closed) return ask(text, to);
      },
    });
    // While this composer has the mic, the project's marked answers are counted here.
    restoreRoomHandler = chat.onRoomConversation;
    chat.onRoomConversation = (id) => {
      if (id === p.id) vc?.controller.noteRoomConversation();
    };
    slot.replaceChildren(vc.el);
    vc.focus();
  })();

  async function close() {
    if (closed) return;
    closed = true;
    window.clearTimeout(openingTimer);
    if (restoreRoomHandler !== undefined) chat.onRoomConversation = restoreRoomHandler;
    window.clearInterval(timer);
    el.remove();
    onClosed();
    await unparkComposer(token, async () => {
      if (!vc) return;
      try {
        await vc.controller.release();
      } finally {
        vc.destroy();
      }
    });
  }

  return { el, close };
}

function turnEl(p: Project, t: Turn): HTMLElement {
  const label = isHelpTurn(t) ? HELP : t.label;
  const parts: HTMLElement[] = [];
  if (!t.posted) {
    const attached = sentAttachments(t.text);
    const body = markdown(attached?.body ?? t.text, undefined, undefined, `popover:${t.id}`, undefined, p.id);
    parts.push(h("div", { class: "msg me" }, h("div", { class: "bubble" }, ...body,
      attached ? sentAttachmentStrip(attached.files, p.id) : null)));
  }
  for (const r of t.replies) {
    if (r.note) continue;
    parts.push(
      h(
        "div",
        { class: `msg${r.isFinal ? "" : " progress"}` },
        h("div", { class: "who" }, h("b", {}, r.from || label), r.isFinal ? null : h("span", {}, "progress"), reviewBadge(r.text, r.review)),
        ...markdown(withoutTicket(stripMarkers(r.text)), undefined, undefined, `popover:${t.id}#${t.replies.indexOf(r)}`, undefined, p.id, undefined, /* agent */ true),
      ),
    );
  }
  // Filing it is the host's: only their chat shows the card.
  if (pendingTicket(t) && !isGuestIn(p.id)) parts.push(h("div", { class: "working note" }, "Help wrote a support ticket for this. File it in the project’s chat."));
  if (t.cancelled && !t.answered) parts.push(h("div", { class: "working note cancelled" }, "Cancelled"));
  else if (!t.answered) {
    parts.push(
      h(
        "div",
        { class: "working" },
        h("span", { class: "dots" }, h("i", {}), h("i", {}), h("i", {})),
        h("span", {}, `Waiting for ${label}, `, h("span", { "data-since": String(t.at) }, elapsed(Date.now() - t.at))),
      ),
    );
  }
  return h("div", { class: "yk-pop-turn", "data-message": t.id }, ...parts);
}

/** Below the rectangle if it fits, else above it (growing upward), kept on screen. */
function place(el: HTMLElement, sel: Rect) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(WIDTH, vw - 2 * GAP);
  const top = Math.max(0, Math.min(sel.top, vh));
  const bottom = Math.max(0, Math.min(sel.bottom, vh));
  el.style.width = `${w}px`;
  el.style.left = `${Math.max(GAP, Math.min(sel.left, vw - w - GAP))}px`;
  const below = vh - bottom - GAP;
  const above = top - GAP;
  if (below >= 260 || below >= above) {
    const y = Math.min(bottom + GAP, vh - 200);
    el.style.top = `${y}px`;
    el.style.maxHeight = `${vh - y - GAP}px`;
  } else {
    el.style.bottom = `${vh - top + GAP}px`;
    el.style.maxHeight = `${above - GAP}px`;
  }
}
