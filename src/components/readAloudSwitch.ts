// Speak reads new replies in the visible chat, one metered reply at a time.
import { onSpeakMode, repliesMuted } from "../speech/playback";
import { setMode, state } from "../app";
import { AI_OFF_NOTICE, CREDITS_UNREADABLE_NOTICE, NO_CREDITS_NOTICE, type AiStatus } from "../aiSettings";
import { onStop } from "../stopSignal";
import type { Voice } from "../speech/player";
import { button, h } from "../dom";
import { aiStatusNow, onAiStatus, readStatus, say as announce, shared, voicesReady } from "./listenButton";

/** Replies that finished before this time are not new. */
let since = Date.now();
/** Replies already queued or read, by thread, reply and finish time (a reply's index can shift). */
const heard = new Set<string>();
type Item = { key: string; body: () => Element | null; voice?: () => Voice };
const queue: Item[] = [];
/** The reply automatic Speak started (only its refusal blocks later replies), and whether its
 *  reading is still the player's. */
let mine: string | null = null;
let reading = false;
/** The chat being drawn and the replies in it, and the replies in its previous draw when it was
 *  already on screen then: a reply is live only if it is new since that draw. */
let drawn: { project: string; ids: Set<string> } | null = null;
let before: Set<string> | null = null;
/** When the open chat came on screen: a reply polled in after that may have finished before. */
let onScreenSince = 0;
let checkingBalance = false;
let subscribed = false;
let notice: { el: HTMLElement; fromStatus: boolean } | null = null;
let speakMode = false, blockedByStop = false, blockedByAi = false;
const automatic = () => speakMode && !blockedByStop && !blockedByAi;
onSpeakMode(active => {
  speakMode = active;
  if (!active) say(null);
  queue.length = 0;
  if (active && state.role !== "guest") { blockedByStop = blockedByAi = false; since = Date.now(); watch(); }
});

function clearQueued() {
  queue.length = 0;
  heard.clear();
  reading = false;
}

/** The player announces its own refusal; status refusals need both visible and spoken text. */
function say(text: string | null, spoken = false) {
  notice?.el.remove();
  notice = null;
  if (!text) return;
  if (!spoken) announce(text);
  const settings = text === AI_OFF_NOTICE || text === NO_CREDITS_NOTICE
    ? button("Open Settings", () => { say(null); setMode({ kind: "settings" }); }) : null;
  const el = h("div", { class: "speak-refusal", role: "region", "aria-label": "Reply audio notice" },
    h("span", {}, spoken ? `Last playback attempt: ${text}` : text), settings, button("Dismiss", () => say(null)));
  document.body.append(el);
  notice = { el, fromStatus: !spoken };
}

/** Why automatic replies cannot start, or null when they can. */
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
    if (s.status === "playing" && notice && !notice.fromStatus) say(null);
    // Done, refused, stopped, or another reply's Listen took the player over.
    if (s.key !== mine || (s.status !== "playing" && s.status !== "charging")) reading = false;
    if (automatic() && s.stopped && was) {
      blockedByStop = true;
      // Stop or Escape prevents the next queued reply from starting in its place.
      clearQueued();
      return;
    }
    if (was && s.status === "refused" && s.key === mine && automatic()) {
      // The charge refused (no credits, AI Enabled off): stop reading new replies until the status recovers.
      blockedByAi = true;
      clearQueued();
      say(s.notice, true);
      return;
    }
    if (s.status !== "playing" && s.status !== "charging") queueMicrotask(next);
  });
  onStop(() => {
    if (!automatic()) return;
    blockedByStop = true;
    clearQueued();
  });
  onAiStatus((s) => {
    if (s && !refusal(s)) blockedByAi = false;
    // Out of credits, the reply already paid for finishes; AI Enabled off has stopped it already.
    // An unreadable status is no answer: only AI Enabled off or no credits block playback.
    if (automatic() && s && refusal(s)) {
      blockedByAi = true;
      clearQueued();
      say(refusal(s));
    } else if (notice?.fromStatus && s && !refusal(s)) {
      say(null);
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

/** Queues reply `id` (finished at `at`) while Speak is active and the reply appeared in the open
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
