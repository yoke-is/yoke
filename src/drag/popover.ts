// The chat popover a drag opens: the voice composer, anchored to the dragged
// rectangle, sending to the project's chief of staff with the selection's
// context block ahead of the text. Its exchange stays here: the main chat leaves it out, and
// opening the same selection again shows what was asked about it before.

import { used } from "../called";
import { render, state } from "../app";
import { sentAttachments } from "../attachLogic";
import { chat, sendMessage, threadTurns } from "../chat";
import { channelGone, channelName, currentChannel, whereLine } from "../components/channelsPanel";
import { sentAttachmentStrip } from "../components/attachmentTile";
import { parkComposer, unparkComposer } from "../components/composer";
import { h } from "../dom";
import { topLayer } from "../components/modal";
import { reviewBadge } from "../components/reviewBadge";
import { markdown } from "../components/markdownView";
import { hostOnlyMark } from "../imessageLogic";
import type { Project } from "../logic";
import { chiefLabel, deliveryDetail, elapsed, onlyRoomMarker, OPENING_QUESTION, SLOW_MS, stripMarkers, type Turn } from "../thread";
import { HELP, isHelpTurn, pendingTicket, toHelp, withoutTicket } from "../help";
import { isGuestIn } from "../role";
import { SEND_FAILED } from "../voice/backend";
import { createVoiceComposer, type VoiceComposer } from "../voice/composer";
import { voicePrefs } from "../voicePrefs";
import type { Rect } from "./selection";
import { placePopover } from "./popoverLogic";
import { selectionTagLine } from "./tag";

export { OPENING_QUESTION };

/** Wide enough for the composer's controls in one row, Auto-send included (they need ~430 px). */
const WIDTH = 520;
const GAP = 8;
/** How much taller the composer is than the line its slot holds until it arrives. */
const COMPOSER_ROOM = 104;
/** How long the opening question waits, so Esc right after the drag still sends nothing. */
export const OPENING_GRACE_MS = 1500;

/** The words left unsent when a window closed, by project, channel and what it was about. They come back when
 *  it is opened on the same thing again, until Yoke quits. */
const unsent = new Map<string, string>();

export interface Popover {
  el: HTMLElement;
  /** Cancel: send nothing more, keep the unsent words for the next time, and give the mic back to the main composer. */
  close(): Promise<void>;
}

/** `onClosed` runs once, however it closes. `asks`: the Concierge, or Help (who the Concierge then answers as). */
export function openPopover(p: Project, sel: Rect, block: string, onClosed: () => void, prepareOpening?: (text: string) => Promise<string>, subject: "selection" | "screenshot" = "selection", asks: "concierge" | "help" = "concierge"): Popover {
  const label = asks === "help" ? HELP : chiefLabel(p);
  const addressed = (text: string) => (asks === "help" ? toHelp(text) : text);
  // Opened over the chat, it asks in the channel on screen then, whose words the selection may hold.
  let channel: string | false = state.view === "chat" ? currentChannel(p.id) : false;
  // Filed by the channel they were for: a private one's words mustn't come back over another.
  const about = (to: string | false) => JSON.stringify([p.id, block, to]);
  const keep = (words: string[], to: string | false) => {
    const all = words.filter((w) => w.trim()).join(" ");
    if (all) unsent.set(about(to), all);
  };
  const kept = (to: string | false) => unsent.get(about(to)) ?? "";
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
    prepareOpening ? h("p", { class: "muted", role: "status" }, `The ${subject === "screenshot" ? "screenshot" : "image with your sketch"} is included with the opening question.`) : null,
    thread,
    failed,
    where,
    slot,
  );
  const layer = topLayer();
  layer.append(el);
  // A dialog it sits in takes it along when it closes: the mic goes back to the main composer then too.
  const layerClosed = () => void close();
  layer.addEventListener("close", layerClosed);
  // Until the composer arrives its slot holds one line: room for it is kept from the start, so the
  // popover doesn't move once it does.
  let composerRoom = COMPOSER_ROOM;
  place(el, sel, composerRoom);
  // Placed again whenever what it holds changes (an answer, a failed send, the composer, a line
  // about a gone channel) or the window does, so the composer is never pushed off screen.
  let placing = 0;
  const placeSoon = () => {
    if (!placing) placing = window.requestAnimationFrame(() => {
      placing = 0;
      place(el, sel, composerRoom);
    });
  };
  const grew = new MutationObserver(placeSoon);
  grew.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"], characterData: true });
  window.addEventListener("resize", placeSoon);

  let vc: VoiceComposer | null = null;
  let restoreRoomHandler: typeof chat.onRoomConversation | undefined;
  const token = {};
  let closed = false;
  let shown = "";

  // The main view re-renders on its own schedule; this only redraws when its turns change.
  const unsure = (t: Turn) => deliveryDetail(chat.threads.get(p.id) ?? [], t, answerer(t));
  const only = (t: Turn) => hostOnlyMark(chat.threads.get(p.id), t.id);
  const mine = (): Turn[] => threadTurns(p.id).filter((t) => t.context === block);
  function refresh() {
    const turns = mine();
    const key = JSON.stringify(turns.map((t) => [t.id, t.replies.length, t.answered, t.cancelled, unsure(t), only(t)]));
    if (key !== shown) {
      shown = key;
      thread.replaceChildren(...turns.map((t) => turnEl(p, t, unsure(t), only(t))));
      thread.hidden = turns.length === 0;
      thread.scrollTop = thread.scrollHeight;
    }
    showWhere();
    for (const c of thread.querySelectorAll<HTMLElement>("[data-since]")) {
      const since = elapsed(Date.now() - Number(c.dataset.since));
      if (c.textContent !== since) c.textContent = since;
    }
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

  /** Asks in `to`, the channel this was for when the person pressed Send or opened it. The opening
   *  question goes by itself (`theirs` is false), so it isn't counted as a message they sent. */
  async function ask(typed: string, to: string | false, theirs = true) {
    const text = addressed(typed);
    if (!state.projects.some((x) => x.id === p.id)) throw { kind: "send", message: "That project was removed from Yoke." };
    const was = to && (to !== channel || gone()) ? to : null;
    if (was) {
      showWhere();
      throw { kind: "send", message: `${channelName(p.id, was)} is gone, or you’re not in it any more.` };
    }
    if (await sendMessage(p, text, block, true, undefined, [], to)) {
      if (theirs) used("message_sent");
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
    if (!closed) await ask(text, to, false);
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
        if (!closed) return ask(text, to).catch((e) => {
          // Closed meanwhile: no box is left to put the unsent words back in.
          if (closed) keep([text, kept(to)], to);
          throw e;
        });
        // Closing (Esc, ×) means send nothing: what it flushes is kept, ahead of what was typed after it.
        keep([text, kept(to)], to);
      },
    });
    // While this composer has the mic, the project's marked answers are counted here.
    restoreRoomHandler = chat.onRoomConversation;
    chat.onRoomConversation = (id) => {
      if (id === p.id) vc?.noteRoomConversation();
    };
    composerRoom = 0;
    slot.replaceChildren(vc.el);
    const words = kept(channel);
    unsent.delete(about(channel));
    if (words) vc.controller.handBack(words);
    vc.focus();
  })();

  async function close() {
    if (closed) return;
    closed = true;
    layer.removeEventListener("close", layerClosed);
    window.clearTimeout(openingTimer);
    if (restoreRoomHandler !== undefined) chat.onRoomConversation = restoreRoomHandler;
    window.clearInterval(timer);
    grew.disconnect();
    window.removeEventListener("resize", placeSoon);
    window.cancelAnimationFrame(placing);
    el.remove();
    onClosed();
    await unparkComposer(token, async () => {
      if (!vc) return;
      try {
        const words = await vc.controller.release();
        keep([kept(channel), words], channel);
      } finally {
        vc.destroy();
      }
    });
  }

  return { el, close };
}

/** Who answers `t`: the Concierge answers as Help when Help was asked. */
const answerer = (t: Turn) => (isHelpTurn(t) ? HELP : t.label);

function turnEl(p: Project, t: Turn, unsure: string | null, only: Record<string, string>): HTMLElement {
  const label = answerer(t);
  const parts: HTMLElement[] = [];
  if (!t.posted) {
    const attached = sentAttachments(t.text);
    const body = markdown(attached?.body ?? t.text, undefined, undefined, `popover:${t.id}`, undefined, p.id);
    parts.push(h("div", { class: "msg me" }, h("div", { class: "bubble" }, ...body,
      attached ? sentAttachmentStrip(attached.files, p.id) : null)));
  }
  for (const r of t.replies) {
    if (r.note || onlyRoomMarker(r.text)) continue;
    parts.push(
      h(
        "div",
        { class: `msg${r.isFinal || r.front ? "" : " progress"}` },
        h("div", { class: "who" }, h("b", {}, r.from || label), r.isFinal || r.front ? null : h("span", {}, "progress"), reviewBadge(r.review)),
        ...markdown(withoutTicket(stripMarkers(r.text)), undefined, undefined, `popover:${t.id}#${t.replies.indexOf(r)}`, undefined, p.id, undefined, /* agent */ true),
      ),
    );
  }
  // Filing it is the host's: only their chat shows the card.
  if (pendingTicket(t) && !isGuestIn(p.id)) parts.push(h("div", { class: "working note" }, "Help wrote a support ticket for this. File it in the project’s chat."));
  if (t.cancelled && !t.answered) parts.push(h("div", { class: "working note cancelled" }, "Cancelled"));
  else if (t.notSent && !t.answered) parts.push(h("div", { class: "working slow" }, `Not sent to ${label}. Ask again in the chat.`));
  else if (!t.answered) {
    parts.push(
      h(
        "div",
        { class: "working", ...(unsure ? { title: unsure } : {}) },
        h("span", { class: "dots" }, h("i", {}), h("i", {}), h("i", {})),
        h("span", {}, `${t.sending ? "Sending to" : "Waiting for"} ${label}, `, h("span", { "data-since": String(t.at) }, elapsed(Date.now() - t.at))),
      ),
    );
  }
  return h("div", { class: "yk-pop-turn", "data-message": t.id, ...only }, ...parts);
}

/** Next to the rectangle, as tall as it would be uncapped plus `extra`, kept wholly on screen:
 *  [`placePopover`]. Only a placement that changed is written. */
function place(el: HTMLElement, sel: Rect, extra: number) {
  const width = `${Math.max(0, Math.min(WIDTH, window.innerWidth - 2 * GAP))}px`;
  if (el.style.width !== width) el.style.width = width;
  // Its height uncapped, read without lifting the cap: lifting it would let the thread grow, and
  // WebKit then moves the thread's scroll, so a person reading the newest answer loses it.
  const thread = el.querySelector<HTMLElement>(".yk-pop-thread");
  const threadCap = thread ? parseFloat(getComputedStyle(thread).maxHeight) : NaN;
  const threadWhole = thread ? Math.min(thread.scrollHeight, Number.isNaN(threadCap) ? Infinity : threadCap) : 0;
  // scrollHeight leaves out the border, which max-height counts, and rounds down.
  const border = el.offsetHeight - el.clientHeight;
  const need = Math.ceil(el.scrollHeight - (thread?.clientHeight ?? 0) + threadWhole + border + 1) + extra;
  const p = placePopover(sel, window.innerWidth, window.innerHeight, need, WIDTH, GAP);
  const placed: [string, string][] = [
    ["width", `${p.width}px`],
    ["left", `${p.left}px`],
    ["top", p.top === undefined ? "" : `${p.top}px`],
    ["bottom", p.bottom === undefined ? "" : `${p.bottom}px`],
    ["max-height", `${p.maxHeight}px`],
  ];
  for (const [name, value] of placed) if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value);
}
