// What the listening bar and the composer's voice controls show, derived from the controller's
// view in one place so it can be tested.
import { type LevelSample, type Mode, type VoiceView } from "./controller";
import { talkKeyShort } from "./talkKey";

export const BACKGROUND = "Paused while Yoke is in the background";
export const ELSEWHERE = "Paused. Click this box to talk here";
export const OUTPUT_PAUSED = "Paused while Yoke speaks";
/** Speak reads replies aloud, which uses credits whether or not reply audio is muted. */
export const SPEAK_TIP = "Talk hands-free. Replies are read aloud and use credits, also while muted.";

export type Tone = "idle" | "busy" | "live" | "hearing" | "counting" | "muted" | "blocked" | "warn" | "responding";

export interface BarState {
  visible: boolean;
  caption: string;
  /** The key the caption starts with, drawn as a key pill ("[Fn] to talk"). */
  captionKey?: string;
  tone: Tone;
  /** Draw the level bars (only while the mic is open). */
  levels: boolean;
  /** Why a pause won't send in Speak with Auto-send on; empty otherwise. */
  hint?: string;
  sendNow?: boolean;
  /** How much of the send countdown has run, 0..1, while one runs. */
  progress?: number;
}

/** Push to talk has no fixed label: its button names the talk key ("[Fn] to talk"). */
export const MODE_LABEL: Record<Exclude<Mode, "ptt">, string> = { send: "Send", speak: "Speak" };

const STAGE_LABEL = {
  download: "Downloading speech model",
  load: "Loading speech model",
} as const;

export function barState(v: VoiceView, replyMuted = false): BarState {
  const hidden: BarState = { visible: false, caption: "", tone: "idle", levels: false };
  if (!v.available || (v.mode === "send" && !v.listening)) return hidden;
  if (v.problem && v.problem.kind.startsWith("mic-")) {
    const caption = v.problem.kind === "mic-unanswered" ? "Microphone not allowed yet" : "Microphone blocked";
    return { visible: true, caption, tone: "blocked", levels: false };
  }
  if (v.problem && (v.problem.kind === "no-mic" || v.problem.kind === "model" || v.problem.kind === "stream")) {
    return { visible: true, caption: v.problem.kind === "model" ? "Speech model unavailable" : "Microphone unavailable", tone: "blocked", levels: false };
  }
  if (v.model) {
    const pct = v.model.fraction === null ? "" : ` ${Math.floor(v.model.fraction * 100)}%`;
    return { visible: true, caption: `${STAGE_LABEL[v.model.stage]}${pct}`, tone: "busy", levels: false };
  }
  if (v.muted) return { visible: true, caption: "Mic off", tone: "muted", levels: false };
  if (v.background && (v.mode === "speak" || v.countdown)) return { visible: true, caption: BACKGROUND, tone: "muted", levels: false };
  if (v.outputPlaying) return { visible: true, caption: replyMuted ? "Muted" : "Responding", tone: "responding", levels: false };
  if (v.starting) return { visible: true, caption: "Starting mic", tone: "busy", levels: false };
  if (v.listening) {
    if (v.problem?.kind === "silent-mic") return { visible: true, caption: "Mic is silent", tone: "warn", levels: true };
    if (v.countdown) return countdownBar(v.countdown, true);
    // Quiet, with words not yet committed: the pause is being transcribed.
    if (!v.speaking && v.interim) return { visible: true, caption: "Transcribing", tone: "busy", levels: true, hint: speakHint(v) };
    return { visible: true, caption: v.speaking ? "Hearing you" : "Listening", tone: v.speaking ? "hearing" : "live", levels: true, hint: speakHint(v) };
  }
  if (v.mode === "ptt") {
    // Its mic is closed by the time it counts down.
    if (v.countdown) return countdownBar(v.countdown, false);
    if (v.notice) return { visible: true, caption: v.notice, tone: "idle", levels: false };
    const key = talkKeyShort();
    return { visible: true, caption: `${key} to talk`, captionKey: key, tone: "idle", levels: false };
  }
  return { visible: true, caption: "Mic off", tone: "muted", levels: false };
}

function countdownBar(c: NonNullable<VoiceView["countdown"]>, levels: boolean): BarState {
  const progress = 1 - c.fraction;
  if (c.paused) return { visible: true, caption: "Paused while you type", tone: "counting", levels, hint: "restarts when you stop", progress };
  return { visible: true, caption: countdownLabel(c.remainingMs), tone: "counting", levels, progress, sendNow: true };
}

/** Bar heights in 0..1 for the last `n` level readings, oldest first, left-padded with zeros.
 *  On a dB scale from -55 dB (room quiet) to -10 dB (loud speech), so normal speech moves
 *  the bar without pinning it. */
export function barHeights(levels: LevelSample[], n: number): { height: number; speech: boolean }[] {
  const tail = levels.slice(-n);
  const pad = Array.from({ length: Math.max(0, n - tail.length) }, () => ({ height: 0, speech: false }));
  return [...pad, ...tail.map((l) => ({ height: levelHeight(l.rms), speech: l.speech }))];
}

export function levelHeight(rms: number): number {
  if (!(rms > 0)) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db + 55) / 45));
}

function speakHint(v: VoiceView): string {
  if (v.mode !== "speak" || !v.autoSend) return "";
  if (v.draft.trim() && v.pauseWontSend) return "press Send";
  return "";
}

export function countdownLabel(remainingMs: number): string {
  return `Sending in ${Math.max(1, Math.ceil(remainingMs / 1000))}s`;
}

export interface Banner {
  text: string;
  /** Offer the one-click path to System Settings. */
  settings: boolean;
  /** Offer a retry ("Try again", or the failed mode's button). */
  retry: boolean;
}

/** What the "Not you" line says about the speech Speak held, or null when nothing is held. */
export function heldLine(v: VoiceView): string | null {
  if (!v.held) return null;
  const quoted = `“${v.held.text}”`;
  const line = v.held.count > 1 ? `${v.held.count} held, not sent. Latest: ${quoted}` : `Held, not sent: ${quoted}`;
  // The check itself failed for the latest. Recording again in Settings fetches a missing or
  // broken model; a one-off failed measurement needs nothing.
  if (v.held.unchecked === "model")
    return `Couldn't check the latest was your voice: record your voice again in Settings to fix it. ${line}`;
  if (v.held.unchecked === "measure") return `Couldn't check the latest was your voice. ${line}`;
  return line;
}

/** The one-line notice under the bar, or null. The System Settings link appears only when
 *  Yoke is actually listed there (denied), never for a prompt nobody answered yet. */
export function banner(v: VoiceView): Banner | null {
  const b = problemBanner(v);
  // In Push to talk the mic opens only while held, so holding is the retry; only the model reloads on its own.
  return b && v.mode === "ptt" && v.problem?.kind !== "model" ? { ...b, retry: false } : b;
}

function problemBanner(v: VoiceView): Banner | null {
  const p = v.problem;
  if (!p) return null;
  switch (p.kind) {
    case "mic-denied":
      return { text: "Yoke can't hear you: microphone access is off.", settings: v.settingsLink, retry: false };
    case "mic-restricted":
      return { text: "A device policy (Screen Time or MDM) blocks the microphone.", settings: false, retry: false };
    case "mic-unanswered":
      return { text: "The microphone prompt went unanswered.", settings: false, retry: true };
    case "silent-mic":
      return { text: p.message, settings: false, retry: false };
    case "no-mic":
    case "model":
    case "stream":
    case "failed":
      return { text: p.message, settings: false, retry: true };
    case "cancelled":
      return null;
    default:
      return { text: p.message, settings: false, retry: false };
  }
}

export function modeDisabledReason(mode: Mode, v: VoiceView): string | null {
  if (mode === "send") return null;
  if (v.available === false) return "Voice isn't in this build of Yoke";
  return null;
}
