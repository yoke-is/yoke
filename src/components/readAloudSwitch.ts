// The app bar's Read aloud switch: while on, each reply that finishes in the open chat is read
// aloud in turn, never over another reading, and each one is charged like a Listen press.
// Offered only while AI Enabled is on with credits to spend.
import { Volume2 } from "lucide";
import { render, setMode, state } from "../app";
import { AI_OFF_NOTICE, CREDITS_UNREADABLE_NOTICE, NO_CREDITS_NOTICE, type AiStatus } from "../aiSettings";
import { button, h } from "../dom";
import { onStop } from "../stopSignal";
import type { Voice } from "../speech/player";
import { iconButton } from "./icons";
import { aiStatusNow, onAiStatus, readStatus, say as announce, shared } from "./listenButton";

const KEY = "yoke.readAloud";
export const READ_ALOUD_TIP = "Read new replies aloud";

let on = globalThis.localStorage?.getItem(KEY) === "1";
/** Replies that finished before this time are not new. */
let since = Date.now();
/** Replies already queued or read, by thread, reply and finish time (a reply's index can shift). */
const heard = new Set<string>();
type Item = { key: string; body: () => Element | null; voice?: () => Voice };
const queue: Item[] = [];
/** The reply this switch started, so only its refusal turns the switch off. */
let mine: string | null = null;
let notice: string | null = null;
let dismissing = false;
/** The notice came from the AI status, so a status without a refusal makes it untrue. */
let fromStatus = false;
let subscribed = false;
let toggle: HTMLButtonElement | null = null;

export const readAloudOn = () => on;

function set(next: boolean) {
  on = next;
  globalThis.localStorage?.setItem(KEY, next ? "1" : "0");
  queue.length = 0;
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

function next() {
  if (!on || busy()) return;
  for (let item = queue.shift(); item; item = queue.shift()) {
    const root = item.body();
    if (!root) continue;
    mine = item.key;
    void shared().play(item.key, root, { voice: item.voice });
    return;
  }
}

function watch() {
  if (subscribed) return;
  subscribed = true;
  shared().subscribe((s) => {
    if (s.status === "refused" && s.key === mine && on) {
      // The charge refused (no credits, AI Enabled off): stop reading new replies until asked.
      set(false);
      say(s.notice, true);
      render();
      return;
    }
    if (s.status !== "playing" && s.status !== "charging") queueMicrotask(next);
    paint();
  });
  onStop(() => {
    if (!on) return;
    set(false);
    render();
  });
  onAiStatus((s) => {
    // Out of credits, the reply already paid for finishes; AI Enabled off has stopped it already.
    if (on && refusal(s)) {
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

/** Queues reply `id` (finished at `at`) when the switch is on and it finished after the switch
 *  was turned on. `key` is its Listen key, so its Listen button shows the reading. */
export function readNewReply(id: string, at: number, key: string, body: () => Element | null, voice?: () => Voice) {
  if (!on || state.role === "guest" || at < since || heard.has(id)) return;
  heard.add(id);
  watch();
  queue.push({ key, body, voice });
  // The reply's body is on the page only once the render that found it has finished.
  queueMicrotask(next);
}

async function press() {
  watch();
  say(null);
  if (on) {
    set(false);
    if (busy()) shared().stop();
    render();
    return;
  }
  await readStatus(true);
  const why = refusal(aiStatusNow());
  if (why) say(why);
  else set(true);
  render();
}

function paint() {
  if (!toggle) return;
  const s = aiStatusNow();
  toggle.setAttribute("aria-pressed", String(on));
  toggle.classList.toggle("speaking", on && busy());
  toggle.title = s && !s.enabled ? "Read-aloud is part of AI Enabled." : READ_ALOUD_TIP;
}

/** The switch and any notice under it; none for a guest, whose credits the host refuses. */
export function readAloudSwitch(): HTMLElement | null {
  if (state.role === "guest") return null;
  if (aiStatusNow() === undefined) void readStatus();
  // Kept across redraws so keyboard focus stays on it.
  toggle ??= iconButton(Volume2, "Read aloud", () => void press(), "bar-icon read-aloud-toggle");
  paint();
  const settings = notice === AI_OFF_NOTICE || notice === NO_CREDITS_NOTICE ? button("Open Settings", () => (say(null), render(), setMode({ kind: "settings" })), "primary") : null;
  return h("span", { class: "read-aloud" }, toggle, notice ? h("span", { class: "read-aloud-notice" }, notice, settings) : null);
}
