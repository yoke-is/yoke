// Speak reads new replies in the visible chat, one metered reply at a time.
import { automaticReplyAllowed, onSpeakEligibility, onSpeakMode, onSpeakPicked, onSpokenReplies, prepareAutomaticReply, setReplyAudioNotice, spokenReplies } from "../speech/playback";
import { setMode } from "../app";
import { isGuestIn } from "../role";
import { AI_OFF_NOTICE, CREDITS_UNREADABLE_NOTICE, NO_CREDITS_NOTICE, type AiStatus } from "../aiSettings";
import { onStop } from "../stopSignal";
import type { Voice } from "../speech/player";
import { aiStatusNow, onAiStatus, readStatus, say as announce, shared, statusReadsBegun, voicesReady } from "./listenButton";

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
let preparing = false;
let lease: { eligible(): boolean; release(): void } | null = null;
/** The chat being drawn and the replies in it, and the replies in its previous draw when it was
 *  already on screen then: a reply is live only if it is new since that draw. */
let drawn: { project: string; ids: Set<string> } | null = null;
let before: Set<string> | null = null;
/** When the open chat came on screen: a reply polled in after that may have finished before. */
let onScreenSince = 0;
let checkingBalance = false;
let subscribed = false;
let notice: { fromStatus: boolean; held?: true } | null = null;
let speakMode = false, blockedByStop = false, blockedByAi = false;
/** The audio output failed, and what the notice says of it: each later reply would be charged and
 *  fail too, until a Listen plays or a person selects Speak. */
let blockedByError: string | null = null;
/** The player's status at its previous update: an error is new only when this wasn't one. */
let lastStatus = "idle";
/** The status reads begun when the server last refused a charge: only a read begun after that can
 *  say credits or AI Enabled came back. */
let refusedAtRead = 0;
/** Whether Speak reads replies now. Reading is charged to this Mac's credits, so never in someone else's project. */
const automatic = () => speakMode && spokenReplies() && !!drawn && !isGuestIn(drawn.project) && automaticReplyAllowed() && !blockedByStop && !blockedByError &&
  (!blockedByAi || (aiStatusNow()?.enabled === true && aiStatusNow()?.balance_units === 0));
onSpeakMode(active => {
  speakMode = active;
  if (!active) say(null);
  queue.length = 0;
  if (active) { blockedByAi = false; since = Date.now(); watch(); }
  // A rebuilt composer draws the notice again, after the click that may be a person picking
  // Speak (which turns Speak on first, then lifts the hold) has run.
  if (active) queueMicrotask(() => { if (speakMode && (blockedByStop || blockedByError)) showHeld(false); });
});
// Stop, Escape or failed audio holds until a person selects Speak; the composer turning Speak off and on
// again when it is rebuilt doesn't lift it.
onSpeakPicked(() => {
  blockedByStop = false;
  blockedByError = null;
  if (notice?.held) say(null);
});

// Turned off in Settings, the reply Speak is reading stops and no other is made or charged. Turned
// on, Speak reads what finishes from now on, whatever had paused it.
onSpokenReplies(on => {
  queue.length = 0;
  say(null);
  if (on) {
    blockedByStop = blockedByAi = false;
    blockedByError = null;
    since = Date.now();
  } else if (reading) {
    reading = false;
    shared().stop();
  }
});

const HELD_NOTICE = "Speak paused. Select Speak to resume.";
const ERROR_PAUSE = "New replies wait until Listen plays one or you select Speak.";
/** The person closed this hold's notice: a rebuilt composer doesn't show it again. */
let heldDismissed = false;

/** Stop or Escape: no new reply is read until a person selects Speak, and Speak says so. */
function hold() {
  blockedByStop = true;
  heldDismissed = false;
  clearQueued();
  // After the other Stop handlers: the composer turns Speak off on Stop, and then there's
  // nothing paused to tell about.
  queueMicrotask(() => { if (speakMode && blockedByStop) showHeld(true); });
}

/** Draws the notice; `spoken` the first time, when the hold begins. Not in someone else's project,
 *  where Speak never reads. */
function showHeld(spoken: boolean) {
  if (notice?.held || heldDismissed || !spokenReplies() || (drawn && isGuestIn(drawn.project))) return;
  const text = blockedByStop || !blockedByError ? HELD_NOTICE : blockedByError;
  notice = { fromStatus: false, held: true };
  if (spoken) announce(text);
  setReplyAudioNotice({ text, dismiss: () => { heldDismissed = true; say(null); } });
}

onSpeakEligibility(active => {
  if (!active) queue.length = 0;
  // A private reply still awaiting authorization must never begin after focus or route loss.
  if (mine && shared().state.key === mine && shared().state.status === "charging" && (!active || (lease && !lease.eligible()))) {
    reading = false;
    shared().stop();
  }
});

function clearQueued() {
  queue.length = 0;
  heard.clear();
  reading = false;
}

/** The player announces its own refusal; status refusals need both visible and spoken text. */
function say(text: string | null, spoken = false) {
  notice = text ? { fromStatus: !spoken } : null;
  if (!text) { setReplyAudioNotice(null); return; }
  if (!spoken) announce(text);
  const canOpenSettings = text === AI_OFF_NOTICE || text === NO_CREDITS_NOTICE;
  setReplyAudioNotice({
    text: spoken ? `Last playback attempt: ${text}` : text,
    ...(canOpenSettings ? { openSettings: () => { say(null); setMode({ kind: "settings" }); } } : {}),
    dismiss: () => say(null),
  });
}

/** Why automatic replies cannot start, or null when they can. */
function refusal(s: AiStatus | null | undefined): string | null {
  if (!s) return CREDITS_UNREADABLE_NOTICE;
  if (!s.enabled) return AI_OFF_NOTICE;
  return s.balance_units === 0 ? NO_CREDITS_NOTICE : null;
}

const busy = () => ["playing", "charging"].includes(shared().state.status);

async function next() {
  if (!automatic() || checkingBalance || preparing || busy()) return;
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
    preparing = true;
    let ready: { eligible(): boolean; release(): void } | null;
    try { ready = await prepareAutomaticReply(); } finally { preparing = false; }
    if (!ready) { if (queue[0] === item) queue.shift(); continue; }
    if (!automatic() || queue[0] !== item || busy()) { ready.release(); return; }
    queue.shift();
    const root = item.body();
    if (!root) { ready.release(); continue; }
    lease = ready;
    mine = item.key;
    reading = true;
    void shared().play(item.key, root, { voice: item.voice, knownNoCredits: aiStatusNow()?.balance_units === 0, redact: true });
    return;
  }
}

function watch() {
  if (subscribed) return;
  subscribed = true;
  shared().subscribe((s) => {
    if (s.status === "charging") {
      // Manual Listen owns this reply now, including while authorization is pending.
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].key === s.key) queue.splice(i, 1);
    }
    if (s.key !== mine || (s.status !== "playing" && s.status !== "charging")) {
      lease?.release(); lease = null;
    }
    const was = reading;
    const failed = s.status === "error" && lastStatus !== "error";
    lastStatus = s.status;
    // A spoken word, not "playing" (which the Mac voice reports before any sound), shows the output works.
    if (s.status === "playing" && s.word && blockedByError) {
      blockedByError = null;
      if (notice?.held && !blockedByStop) say(null);
    }
    if (s.status === "playing" && notice && !notice.fromStatus && !notice.held) say(null);
    // Done, refused, stopped, or another reply's Listen took the player over.
    if (s.key !== mine || (s.status !== "playing" && s.status !== "charging")) reading = false;
    if (automatic() && s.stopped && was) {
      // Stop or Escape prevents the next queued reply from starting in its place.
      hold();
      return;
    }
    if (was && s.status === "refused" && s.key === mine && automatic()) {
      // The charge refused (no credits, AI Enabled off): stop reading new replies until the status recovers.
      blockedByAi = true;
      refusedAtRead = statusReadsBegun();
      clearQueued();
      say(s.notice, true);
      return;
    }
    if (failed && speakMode) {
      // A reply, read by Speak or by Listen, was charged and couldn't play: the next would fail
      // the same way, so read no more until a Listen plays, whoever played this one and even
      // while the window is out of focus.
      blockedByError = `Last playback attempt: ${s.notice} ${ERROR_PAUSE}`;
      heldDismissed = false;
      clearQueued();
      showHeld(true);
      return;
    }
    if (s.status !== "playing" && s.status !== "charging") queueMicrotask(next);
  });
  onStop(() => {
    if (!automatic()) return;
    hold();
  });
  onAiStatus((s, read) => {
    // A healthy answer from a read begun before the refusal predates it: it can't lift the block.
    const stale = read <= refusedAtRead;
    if (s && !refusal(s) && !stale) blockedByAi = false;
    // Out of credits, the reply already paid for finishes; AI Enabled off has stopped it already.
    // An unreadable status is no answer: only AI Enabled off or no credits block playback.
    if (automatic() && s && refusal(s)) {
      blockedByAi = true;
      clearQueued();
      say(refusal(s));
    } else if (notice?.fromStatus && s && !refusal(s) && !stale) {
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
  if (!automatic() || !before || before.has(id) || at < Math.max(since, onScreenSince) || heard.has(id)) return;
  heard.add(id);
  watch();
  queue.push({ key, body, voice });
  // The reply's body is on the page only once the render that found it has finished.
  void voicesReady().then(next);
}
