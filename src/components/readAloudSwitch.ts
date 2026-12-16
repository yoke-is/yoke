// The app bar's Read aloud switch: while on, each reply that finishes in the open chat is read
// aloud in turn, never over another reading, and each one is charged like a Listen press.
// Offered only while AI Enabled is on with credits to spend.
import { Volume2 } from "lucide";
import { onSpeakMode, repliesMuted, setRepliesMuted } from "../speech/playback";
import { render, setMode, state } from "../app";
import { AI_OFF_NOTICE, CREDITS_UNREADABLE_NOTICE, NO_CREDITS_NOTICE, type AiStatus } from "../aiSettings";
import { button, h } from "../dom";
import { onStop } from "../stopSignal";
import type { Voice } from "../speech/player";
import { withShortcut } from "../shortcuts";
import { iconButton } from "./icons";
import { aiStatusNow, onAiStatus, readStatus, say as announce, shared, voicesReady } from "./listenButton";

const KEY = "yoke.readAloud";
export const READ_ALOUD_TIP = "Read new replies aloud (uses credits)";

// Automatic reply audio now follows Speak mode; retire the hidden app-bar preference.
let on = false;
try { globalThis.localStorage?.setItem(KEY, "0"); } catch { /* Storage can be unavailable. */ }
/** Replies that finished before this time are not new. */
let since = Date.now();
/** Replies already queued or read, by thread, reply and finish time (a reply's index can shift). */
const heard = new Set<string>();
type Item = { key: string; body: () => Element | null; voice?: () => Voice };
const queue: Item[] = [];
/** The reply this switch started (only its refusal turns the switch off), and whether its
 *  reading is still the player's. */
let mine: string | null = null;
let reading = false;
/** The chat being drawn and the replies in it, and the replies in its previous draw when it was
 *  already on screen then: a reply is live only if it is new since that draw. */
let drawn: { project: string; ids: Set<string> } | null = null;
let before: Set<string> | null = null;
/** When the open chat came on screen: a reply polled in after that may have finished before. */
let onScreenSince = 0;
let pressing = false;
let checkingBalance = false;
let notice: string | null = null;
let dismissing = false;
/** The notice came from the AI status, so a status without a refusal makes it untrue. */
let fromStatus = false;
let subscribed = false;
let toggle: HTMLButtonElement | null = null;

export const readAloudOn = () => on;
let speakMode = false, blockedByStop = false, blockedByAi = false;
const automatic = () => on || (speakMode && !blockedByStop && !blockedByAi);
onSpeakMode(active => {
  speakMode = active;
  queue.length = 0;
  if (active && state.role !== "guest") { blockedByStop = blockedByAi = false; since = Date.now(); watch(); }
});

function set(next: boolean) {
  on = next;
  globalThis.localStorage?.setItem(KEY, next ? "1" : "0");
  queue.length = 0;
  heard.clear();
  // A reply already paid for may finish, but it is no longer the switch's.
  reading = false;
  if (next) since = Date.now();
}

/** Shows `text` under the switch until the next press, or until focus, a click or Escape goes
 *  elsewhere; announces it unless the player already has (`spoken`). */
function say(text: string | null, spoken = false) {
  notice = text;
  fromStatus = !spoken;
  if (!text) return;
  if (!spoken) announce(text);
  if (dismissing) return;
  dismissing = true;
  const dismiss = () => {
    notice = null;
    render();
  };
  const outside = (e: Event) => {
    if (notice && !(e.target instanceof Element && e.target.closest(".read-aloud"))) dismiss();
  };
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("focusin", outside, true);
  document.addEventListener("keydown", (e) => {
    if (notice && e.key === "Escape") dismiss();
  }, true);
}

/** Why the switch can't turn on, or null when it can. */
function refusal(s: AiStatus | null | undefined): string | null {
  if (!s) return CREDITS_UNREADABLE_NOTICE;
  if (!s.enabled) return AI_OFF_NOTICE;
  return s.active ? null : NO_CREDITS_NOTICE;
}

const busy = () => ["playing", "charging"].includes(shared().state.status);

async function next() {
  if (!automatic() || checkingBalance || busy()) return;
  while (queue.length) {
    const item = queue[0];
    if (aiStatusNow()?.balance_units === 0) {
      checkingBalance = true;
      try {
        await readStatus(true);
      } finally {
        checkingBalance = false;
      }
      if (!automatic() || busy()) return;
      // A route change can discard the queued reply during the balance check.
      if (queue[0] !== item) continue;
    }
    queue.shift();
    const root = item.body();
    if (!root) continue;
    mine = item.key;
    reading = true;
    void shared().play(item.key, root, { voice: item.voice, knownNoCredits: aiStatusNow()?.balance_units === 0, muted: speakMode && repliesMuted() });
    return;
  }
}

function watch() {
  if (subscribed) return;
  subscribed = true;
  shared().subscribe((s) => {
    const was = reading;
    // Done, refused, stopped, or another reply's Listen took the player over.
    if (s.key !== mine || (s.status !== "playing" && s.status !== "charging")) reading = false;
    if (automatic() && s.stopped && (was || !speakMode)) {
      blockedByStop = true;
      // Stop or Escape ends the switch too, so the next queued reply doesn't start in its place.
      set(false);
      render();
      return;
    }
    if (was && s.status === "refused" && s.key === mine && automatic()) {
      // The charge refused (no credits, AI Enabled off): stop reading new replies until the status recovers.
      blockedByAi = true;
      set(false);
      say(s.notice, true);
      render();
      return;
    }
    if (s.status !== "playing" && s.status !== "charging") queueMicrotask(next);
    paint();
  });
  onStop(() => {
    if (!automatic()) return;
    blockedByStop = true;
    set(false);
    render();
  });
  onAiStatus((s) => {
    if (s && !refusal(s)) blockedByAi = false;
    // Out of credits, the reply already paid for finishes; AI Enabled off has stopped it already.
    // An unreadable status is no answer: only AI Enabled off or no credits turn the switch off.
    if (automatic() && s && refusal(s)) {
      blockedByAi = true;
      set(false);
      say(refusal(s));
      render();
    } else if (notice && fromStatus && !refusal(s)) {
      // Its cause has gone (AI Enabled on, credits added): the reason is no longer true.
      say(null);
      render();
    }
  });
}

/** Called as `project`'s chat is drawn; `onScreen` when it was already showing. A chat that has
 *  just come on screen reads nothing from this draw: its replies finished while it was away. */
export function chatShown(project: string, onScreen: boolean) {
  // Another project's chat: the one left behind no longer reads its queued replies.
  if (drawn && drawn.project !== project) queue.length = 0;
  before = onScreen && drawn?.project === project ? drawn.ids : null;
  if (!before) onScreenSince = Date.now();
  drawn = { project, ids: new Set() };
}

/** Called when a view other than a chat is drawn: the chat left behind no longer reads its queued
 *  replies, and coming back to it starts afresh. Its bodies can't be checked instead: a chat
 *  rebuilds every message on each draw, so a detached body doesn't mean the chat has gone. */
export function chatHidden() {
  queue.length = 0;
  drawn = null;
}

/** Queues reply `id` (finished at `at`) when the switch is on and the reply appeared in the open
 *  chat since its last draw. `key` is its Listen key, so its Listen button shows the reading. */
export function readNewReply(id: string, at: number, key: string, body: () => Element | null, voice?: () => Voice) {
  if (!drawn || !id.startsWith(`${drawn.project}:`)) return;
  drawn.ids.add(id);
  // Older replies drawn for the first time (Show earlier), or ones that finished while the chat
  // was away but arrived after it came back, finished before it was on screen.
  if (!automatic() || state.role === "guest" || !before || before.has(id) || at < Math.max(since, onScreenSince) || heard.has(id)) return;
  heard.add(id);
  watch();
  queue.push({ key, body, voice });
  // The reply's body is on the page only once the render that found it has finished.
  void voicesReady().then(next);
}

async function press() {
  if (speakMode) { setRepliesMuted(!repliesMuted()); return; }
  if (pressing) return;
  watch();
  say(null);
  if (on) {
    const own = reading;
    set(false);
    // Only the switch's own reading: a reply the person chose with Listen keeps playing.
    if (own) shared().stop();
    render();
    return;
  }
  pressing = true;
  await readStatus(true).finally(() => (pressing = false));
  const why = refusal(aiStatusNow());
  if (why) say(why);
  else set(true);
  render();
}

function paint() {
  if (!toggle) return;
  const s = aiStatusNow();
  toggle.setAttribute("aria-pressed", String(on));
  toggle.classList.toggle("speaking", on && reading);
  toggle.title = s && !s.enabled ? "Read-aloud is part of AI Enabled." : READ_ALOUD_TIP;
}

/** The switch and any notice under it; none for a guest, whose credits the host refuses. */
export function readAloudSwitch(): HTMLElement | null {
  if (state.role === "guest") return null;
  if (aiStatusNow() === undefined) void readStatus();
  // Kept across redraws so keyboard focus stays on it.
  toggle ??= withShortcut(iconButton(Volume2, "Read aloud", () => void press(), "bar-icon read-aloud-toggle"), "read-aloud");
  paint();
  const settings = notice === AI_OFF_NOTICE || notice === NO_CREDITS_NOTICE ? button("Open Settings", () => (say(null), render(), setMode({ kind: "settings" })), "primary") : null;
  return h("span", { class: "read-aloud" }, toggle, notice ? h("span", { class: "read-aloud-notice" }, notice, settings) : null);
}
