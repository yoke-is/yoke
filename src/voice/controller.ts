// Voice input state for one composer, free of DOM so it can be tested with a fake backend and
// clock. The composer renders `view()` and forwards user actions here.
//
// Modes:
// - send:  mic closed; Enter or the Send button sends.
// - ptt:   mic closed at rest; the held talk key opens it; once the last words are in, a release
//          starts the same countdown Speak runs, unless the hold heard only filler or a single
//          word (see `finishPtt`). Pressing the key again stops it; typing or a click in the box
//          holds it as in Speak.
// - speak: mic open; after you go quiet a countdown runs (scaled by how finished the sentence
//          sounds) and then sends. Talking cancels it; typing or moving the caret pauses it, and
//          it restarts from a full wait a second after the last keystroke. Saying "send it" at
//          the end of an utterance sends at once. Auto-send off disables the countdown.
import { used } from "../called";
import {
  AUTO_SEND_STALE_MS,
  evaluate,
  initialState,
  noteHandEdit,
  noteManualSend,
  noteSpeechEnd,
  noteSpeechResumed,
  noteTranscript,
  pauseCountdown,
  remainingFraction,
  remainingMs,
  resumeCountdown,
  setArmed,
  type AutoSendState,
} from "./upstream/autoSendTimer";
import { endsInFence } from "./formatLogic";
import { SEND_FAILED, toVoiceError, type MicAuth, type Unchecked, type VoiceBackend, type VoiceError, type VoiceEvent } from "./backend";

export type Mode = "send" | "ptt" | "speak";
export const ROOM_WINDOW_MS = 10 * 60_000;
export const ROOM_NOTICE = "Switched to Push to talk: I was hearing room conversation. Click Speak to turn it back on.";
export const MODES: Mode[] = ["send", "ptt", "speak"];
export const LEVEL_HISTORY = 48;
/** How long a push-to-talk release waits for the last words before counting down with what it has. */
export const FINAL_WAIT_MS = 8_000;

export interface LevelSample {
  rms: number;
  speech: boolean;
}

export interface ModelProgress {
  stage: "download" | "load";
  fraction: number | null;
}

export interface VoiceView {
  mode: Mode;
  autoSend: boolean;
  /** null until the first status answer. */
  available: boolean | null;
  mic: MicAuth | null;
  settingsLink: boolean;
  problem: VoiceError | null;
  model: ModelProgress | null;
  muted: boolean;
  /** Said in the listening bar until the next mode change. */
  notice: string | null;
  /** Speak is paused: the window lost focus, or the screen locked or the Mac went to sleep. */
  background: boolean;
  starting: boolean;
  listening: boolean;
  speaking: boolean;
  outputPlaying: boolean;
  pttHeld: boolean;
  /** Set after a failed start so the mic isn't retried in a loop; cleared by a user action. */
  micFailed: boolean;
  /** Recent mic levels, oldest first; `speech` marks readings taken while speech was detected. */
  levels: LevelSample[];
  draft: string;
  /** Words still being spoken, shown under the draft (not editable, not sent) until the pause
   *  commits them to the draft. */
  interim: string;
  /** A pause won't send this draft, because a send failed and handed it back or the user was
   *  away a long time; only Send or more speech will. */
  pauseWontSend: boolean;
  /** Speech Speak held because it wasn't in the owner's voice: the latest segment's words and
   *  how many segments are held. Never sent; "It was me" moves the latest into the draft, and
   *  the one before it shows next. */
  held: { text: string; count: number; unchecked?: Unchecked } | null;
  /** `paused`: frozen while the user types; it restarts from a full wait when they stop. */
  countdown: { remainingMs: number; fraction: number; paused: boolean } | null;
}

export interface Prefs {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export interface ControllerOptions {
  backend: VoiceBackend;
  /** Rejecting hands the words back to the draft, unless `handOff()` ran meanwhile:
   *  then the draft is another conversation's and the words are the caller's to keep. */
  send: (text: string) => void | Promise<void>;
  /** Whether the next Send can go without words; excludes items already being sent. */
  canSendEmpty?: () => boolean;
  /** Whether Send has to wait for the person to say where the words go: they stay in the draft,
   *  and neither Send, a pause nor a push to talk moves them until this is false. */
  waits?: () => boolean;
  /** A send was asked for: it goes now, or once the one before it has. */
  onSend?: () => void;
  /** A send that was asked for won't run: what the caller noted for it isn't for the next one. */
  onSendDropped?: () => void;
  /** Where words are being said: read as each utterance starts, and handed to `onWords` when its
   *  words reach the draft, which can be after the person has gone elsewhere. */
  place?: () => string | undefined;
  onWords?: (place: string) => void;
  onChange?: (v: VoiceView) => void;
  /** Called when the draft changes from outside the text box (a partial, or a send); the
   *  composer replaces the box's text and puts the caret at the end. */
  onDraftReplaced?: (draft: string) => void;
  now?: () => number;
  prefs?: Prefs;
  /** When answers were marked as room conversation, shared by every box the person may be using. */
  roomReplies?: { at: number[] };
  /** Whether Yoke's window is in front, checked when the Mac wakes or unlocks. */
  inFront?: () => boolean;
  /** The id of the thread a send goes to now, which the voice log names on the line of a
   *  countdown that sends and of a push-to-talk release, so the message can be found after. */
  thread?: () => string | undefined;
  /** The draft as it is sent, when that isn't quite as it stands (spaces beside a format's marker), or as it is kept for later when the person leaves it unsent. */
  asSent?: (draft: string, to: "send" | "keep") => string;
}

const MODE_KEY = "yoke.voice.mode";
export const AUTO_KEY = "yoke.voice.autoSend";
const MIC_PROBLEMS = new Set(["mic-denied", "mic-restricted", "mic-unanswered"]);

/** A draft shorter than this many words never auto-sends: a stray "okay" or a cough the
 *  transcriber turned into a word stays in the box for the user to send or clear. */
export const MIN_AUTO_SEND_WORDS = 2;

/** How long a spoken "send it" waits before sending: a VAD segment closes after 0.25 s of
 *  quiet, so "send it ... to the whole channel" must get a moment to go on. */
export const SEND_COMMAND_WAIT_MS = 1_000;

/** Quiet after the last keystroke or caret move before a paused countdown restarts. */
export const TYPING_SETTLE_MS = 1_000;

/** A spoken "send it" closing the utterance, as its own sentence. Not "send it?": that asks,
 *  and not after a comma: "if the tests pass, send it" is an instruction to pass on. */
const SEND_COMMAND = /(^|[.!?]\s*|\s)send it[.!]*\s*$/i;

/**
 * The draft without a trailing spoken "send it", or null when it doesn't end with one.
 * `from` is where this utterance's words begin in the draft: "send it" must open the
 * utterance or follow a sentence break, so "can you send it" stays a sentence.
 */
export function takeSendCommand(draft: string, from: number): string | null {
  const m = SEND_COMMAND.exec(draft);
  if (!m) return null;
  const before = draft.slice(0, m.index + m[1].length);
  if (m[1].trim() === "" && before.slice(from).trim() !== "") return null;
  return before.replace(/[\s,;:]+$/, "");
}

export function wordCount(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** Words said while listening, not asking: a draft of only these is stray speech. */
const FILLER = new Set(["yeah", "yes", "yep", "yup", "mm", "mmm", "hm", "hmm", "mhm", "mhmm", "mm-hm", "mm-hmm", "uh-huh", "uh", "huh", "um", "umm", "okay", "ok", "right", "sure", "oh", "ah"]);

/** The words of `text` with filler set aside, lowercased, apostrophes kept ("what's"). */
function contentWords(text: string): string[] {
  return (text.toLowerCase().replace(/’/g, "'").match(/[\p{L}\p{N}'-]+/gu) ?? [])
    .map((w) => w.replace(/^['-]+|['-]+$/g, ""))
    .filter((w) => /[\p{L}\p{N}]/u.test(w) && !FILLER.has(w));
}

export function fillerOnly(text: string): boolean {
  return contentWords(text).length === 0;
}

export function tooShortToAutoSend(draft: string): boolean {
  return wordCount(draft) < MIN_AUTO_SEND_WORDS || fillerOnly(draft);
}

/** With filler set aside, a Speak draft this long sends on a pause whatever its words. */
export const UNPROMPTED_SEND_WORDS = 4;

/** Words that open a question or a request. A draft under UNPROMPTED_SEND_WORDS sends on a pause
 *  only if its first word after any lead-in is one of these, it names Yoke, or it ends in a
 *  question mark. Fixed on purpose: room talk is as short as a real ask, so the line is drawn
 *  once here rather than tuned per miss, and a word as likely said to the room ("no", "never")
 *  is left out, since a held draft costs a Send and a stray one leaks. English only, like the
 *  speech model. */
const REQUEST_WORDS = new Set([
  "what", "what's", "whats", "how", "how's", "why", "when", "where", "who", "who's", "which",
  "can", "could", "would", "will", "should", "is", "are", "do", "does", "did", "have", "has",
  "tell", "show", "open", "close", "send", "ship", "merge", "push", "pull", "deploy", "stop",
  "cancel", "pause", "continue", "go", "start", "run", "retry", "check", "fix", "make", "add",
  "remove", "delete", "update", "change", "explain", "summarize", "find", "search", "look",
  "give", "write", "read", "list", "try", "use", "ignore", "undo", "approve", "approved", "reply",
  "answer", "please", "let's", "lets", "wait", "hold", "revert", "redo", "rerun", "don't",
]);

/** Said before a request without changing it: "hey, stop", "so can you", "now ship it". */
const LEAD_INS = new Set(["hey", "hi", "so", "now", "and", "then", "but"]);

/**
 * Whether a Speak draft reads as said to Yoke, so a pause may send it: long enough to be a
 * message on its own, or short but a question, a request, or addressed to Yoke by name. Short
 * talk that is none of these ("That one.", "So I'm tired.") is as likely to be said to someone
 * in the room.
 */
export function readsAsRequest(draft: string): boolean {
  const words = contentWords(draft);
  if (words.length >= UNPROMPTED_SEND_WORDS) return true;
  if (/[?？]["'”’)\]]*\s*$/.test(draft) || words.some((w) => /^yoke(?:'s|s)?$/.test(w))) return true;
  return REQUEST_WORDS.has(words.find((w) => !LEAD_INS.has(w)) ?? "");
}

/** Every event and field name the voice log takes; the Rust side reads the same lists from
 *  voiceLog.json, and a test holds the two equal. */
export const LOG_EVENTS = [
  "speaking-on",
  "speaking-off",
  "partial",
  "interim",
  "speech-end",
  "final",
  "arm-skipped-speaking",
  "arm-skipped-short",
  "arm-skipped-handed-back",
  "arm-skipped-not-request",
  "send-command",
  "countdown-arm",
  "countdown-cancel",
  "countdown-fire",
  "countdown-stale",
  "ptt-release",
  "ptt-held-short",
  "ptt-skipped-handed-back",
  "held-not-you",
  "held-unchecked",
  "held-claimed",
] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];
export const LOG_FIELDS = ["words", "ms", "score"] as const;
export type LogData = Partial<Record<(typeof LOG_FIELDS)[number], number>>;

export function joinTranscript(draft: string, text: string): string {
  const t = text.trim();
  if (!t) return draft;
  if (!draft.trim()) return t;
  if (endsInFence(draft)) return `${draft.trimEnd()}\n${t}`;
  return /\s$/.test(draft) ? draft + t : `${draft} ${t}`;
}

export class VoiceController {
  private o: Required<Omit<ControllerOptions, "onChange" | "onDraftReplaced" | "prefs" | "canSendEmpty" | "waits" | "onSend" | "onSendDropped" | "place" | "onWords" | "thread" | "roomReplies">> &
    Pick<ControllerOptions, "onChange" | "onDraftReplaced" | "prefs" | "canSendEmpty" | "waits" | "onSend" | "onSendDropped" | "place" | "onWords" | "thread">;
  private s: VoiceView;
  private timer: AutoSendState = initialState();
  private unlisten: (() => void) | null = null;
  private syncing = false;
  private resync = false;
  private pttSendPending = false;
  /** The hold in progress, or released and waiting for its last words: what it heard, and when
   *  it began and ended, whether its press stopped a send, and the finals still to come from
   *  before it, until which words are an earlier hold's. Null whenever no hold is live. */
  private hold: { heard: string; downAt: number; upAt: number | null; stopped: boolean; before: (() => void)[] } | null = null;
  /** The words of each segment held as not the owner's voice, oldest first. */
  private heldTexts: { text: string; unchecked?: Unchecked; places: string[] }[] = [];
  /** A send is in flight. A later Send with new words or attachments waits for it to
   *  succeed, then sends the current draft. */
  private sending = false;
  private sendQueued = false;
  /** `handOff()` is waiting for the last words: nothing is sent from this draft. */
  private handingOff = false;
  /** Bumped by each hand-off; a send that settles in a later one doesn't touch the draft. */
  private handOffs = 0;
  /** When the last keystroke or caret move landed; null once it has settled. */
  private lastGestureAt: number | null = null;
  /** Where the words of the utterance in progress begin in the draft; null before its first. */
  private utteranceFrom: number | null = null;
  /** A spoken "send it" waiting out SEND_COMMAND_WAIT_MS: how many characters it takes off the
   *  end of the draft, and when the wait began (null while more sound is being heard). New words,
   *  typing or a send cancel it, and the words stay in the draft as words. */
  private command: { cut: number; at: number | null } | null = null;
  private finalWaiters: (() => void)[] = [];
  private pendingFinal: Promise<void> | null = null;
  private destroyed = false;

  constructor(opts: ControllerOptions) {
    this.o = { now: () => Date.now(), asSent: (draft) => draft, ...opts, inFront: opts.inFront ?? (() => true) };
    this.roomReplies = opts.roomReplies ?? { at: [] };
    const mode = (opts.prefs?.get(MODE_KEY) as Mode | null) ?? "send";
    this.s = {
      mode: MODES.includes(mode) ? mode : "send",
      autoSend: opts.prefs?.get(AUTO_KEY) !== "false",
      available: null,
      mic: null,
      settingsLink: false,
      problem: null,
      model: null,
      muted: false,
      background: false,
      notice: null,
      held: null,
      starting: false,
      listening: false,
      speaking: false,
      outputPlaying: false,
      pttHeld: false,
      micFailed: false,
      levels: [],
      draft: "",
      interim: "",
      pauseWontSend: false,
      countdown: null,
    };
  }

  /** Work that would be lost or interrupted by restarting the window. */
  blocksRestart(): boolean {
    return this.sending || this.handingOff || this.pendingFinal !== null || this.s.starting || this.s.listening || this.s.pttHeld || this.s.speaking || !!this.s.draft.trim() || !!this.s.interim.trim() || !!this.s.held || !!this.s.countdown;
  }

  view(): VoiceView {
    return this.s;
  }

  /** The words are about to be for somewhere else: a send asked for but not started, by a press, a
   *  pause, a spoken "send it" or a push to talk, doesn't go there. The words stay in the draft. */
  holdSend(): void {
    // An utterance under way was said here too, and goes on elsewhere.
    const here = this.o.place?.();
    if (this.s.speaking && here !== undefined) this.said.at(-1)?.push(here);
    this.dropSend();
    this.pttSendPending = false;
    this.command = null;
    if (this.s.draft.trim()) this.s.pauseWontSend = true;
    this.timer = noteManualSend(this.timer);
    this.updateCountdown();
    this.changed();
  }

  /** Where each utterance not yet in the draft was said, oldest first: more than one place when
   *  the person moved while speaking. */
  private said: string[][] = [];
  /** Where the latest one was said: words heard after its end are still its own. */
  private lastSaid: string[] | null = null;
  /** The mic opened and nothing has been said since. A session that Stop ended never says its last
   *  utterance is over, and what the session before said comes before anything said in this one. */
  private newSession = false;
  private here(): string[] {
    const place = this.o.place?.();
    return place === undefined ? [] : [place];
  }
  private saidIn(): string[] {
    return this.said[0] ?? this.lastSaid ?? this.here();
  }
  private placed(places = this.saidIn()): void {
    for (const place of new Set(places)) this.o.onWords?.(place);
  }

  async init(): Promise<void> {
    try {
      this.unlisten = await this.o.backend.onEvent((e) => this.onEvent(e));
      const st = await this.o.backend.status();
      this.s.available = st.available;
      this.s.mic = st.mic;
      this.s.settingsLink = st.settings_link;
    } catch {
      this.s.available = false;
    }
    if (!this.s.available) this.s.mode = "send";
    this.enterMode();
    this.changed();
  }

  destroy(): void {
    this.destroyed = true;
    this.unlisten?.();
    this.unlisten = null;
    // Through syncMic, so a start still in flight is stopped once it finishes.
    void this.syncMic();
  }

  // ---- user actions ----

  /** Speak listens only while Yoke is in front and the screen is unlocked: otherwise the mic
   *  is closed, not just ignored, and nothing sends (see `tick`). Back after a short absence, a
   *  held countdown or spoken "send it" starts its wait over; after a long one (a sleep, say)
   *  it is dropped and the draft waits for Send. Push to talk needs a key held in Yoke. */
  setBackground(background: boolean): void {
    background ||= this.locked;
    if (this.s.background === background) return;
    this.s.background = background;
    const now = this.o.now();
    if (background) {
      this.awaySince = now;
      this.timer = pauseCountdown(this.timer, now);
      // Cancels a start still loading the model, before it opens the mic.
      if (this.s.starting) void this.o.backend.stop().catch(() => {});
    } else if (now - (this.awaySince ?? now) > AUTO_SEND_STALE_MS) {
      this.command = null;
      this.resumeAfterPlayback = false;
      this.timer = setArmed(this.timer, false);
      this.armTimer();
      // Until new words, not even a wordless noise starts a countdown on it.
      if (this.s.draft.trim()) this.s.pauseWontSend = true;
    } else {
      this.timer = resumeCountdown(this.timer, now);
      if (this.command) this.command.at = now;
    }
    this.updateCountdown();
    this.changed();
    void this.syncMic();
  }
  private locked = false;
  private awaySince: number | null = null;

  /** An answer the agent marked as room conversation. Two within ten minutes while in Speak
   *  switch to Push to talk: Speak is sending what the room says, not what's meant for Yoke. */
  noteRoomConversation(): void {
    if (this.s.mode !== "speak") return;
    const now = this.o.now();
    this.roomReplies.at = [...this.roomReplies.at, now].filter((t) => now - t <= ROOM_WINDOW_MS);
    if (this.roomReplies.at.length < 2) return;
    this.setMode("ptt");
    this.s.notice = ROOM_NOTICE;
    this.changed();
  }
  private roomReplies: { at: number[] };

  /** The person chose `mode` here. */
  pickMode(mode: Mode): void {
    // Speak picked again opens nothing.
    if (mode !== this.s.mode) this.asked = mode === "speak";
    this.setMode(mode);
  }
  /** The person asked for the mic and it hasn't opened since: Yoke also opens it by itself, as after
   *  reading a reply aloud. */
  private asked = false;

  setMode(mode: Mode): void {
    if (mode !== "send" && !this.s.available) return;
    if (mode === this.s.mode) return;
    this.s.notice = null;
    this.clearHeld();
    this.roomReplies.at = [];
    this.s.mode = mode;
    this.command = null;
    this.s.pttHeld = false;
    this.pttSendPending = false;
    this.hold = null;
    this.s.muted = false;
    this.s.micFailed = false;
    // A countdown begun in the mode left, or held there by reply audio, doesn't send in this one.
    this.timer = setArmed(this.timer, false);
    this.resumeAfterPlayback = false;
    this.o.prefs?.set(MODE_KEY, mode);
    this.enterMode();
    this.changed();
  }

  setAutoSend(on: boolean): void {
    this.s.autoSend = on;
    this.o.prefs?.set(AUTO_KEY, String(on));
    this.armTimer();
    this.changed();
  }

  /** Read Auto-send again: the words now go to another project, which may keep its own. */
  reloadAutoSend(): void {
    const on = this.o.prefs?.get(AUTO_KEY) !== "false";
    if (on === this.s.autoSend) return;
    this.s.autoSend = on;
    this.armTimer();
    this.changed();
  }

  /** Another message box changed the saved mode or Auto-send: this one follows. */
  reloadPrefs(): void {
    const mode = (this.o.prefs?.get(MODE_KEY) as Mode | null) ?? "send";
    if (MODES.includes(mode)) this.setMode(mode);
    this.reloadAutoSend();
  }

  /** "Try again" after an error: reopen the mic (and reload the model in Push to talk). */
  retry(): void {
    if (!this.s.available) return;
    this.s.problem = null;
    this.s.micFailed = false;
    if (this.s.mode === "ptt") void this.prepareModel();
    void this.refreshStatus().then(() => this.syncMic());
    this.changed();
  }

  /** The textarea changed by typing. Typing pauses a running countdown; see `gesture`. */
  typed(text: string): void {
    this.s.draft = text;
    this.utteranceFrom = null;
    this.command = null;
    this.timer = noteHandEdit(noteTranscript(this.timer, text, this.o.now()));
    // An emptied box has nothing to count down for.
    if (!text.trim()) {
      this.timer = noteSpeechResumed(this.timer);
      this.resumeAfterPlayback = false;
    }
    this.gesture();
    this.changed();
  }

  /** The user is working in the box (a keystroke, a caret move, a click): hold the countdown
   *  until TYPING_SETTLE_MS pass with no other. */
  gesture(): void {
    const now = this.o.now();
    this.lastGestureAt = now;
    this.timer = pauseCountdown(this.timer, now);
    if (this.updateCountdown()) this.changed();
  }

  sendNow(): void {
    void this.doSend();
  }

  private preparingReply = false;
  canStartAutomaticReply(): boolean {
    return !this.destroyed && this.s.mode === "speak" && this.s.available === true && !this.s.background && this.o.inFront();
  }
  /** Close capture and accept its final segment before reply audio can produce an echo. */
  async prepareAutomaticReply(): Promise<boolean> {
    if (!this.canStartAutomaticReply()) return false;
    this.preparingReply = true;
    this.resumeAfterPlayback ||= this.timer.phase === "counting";
    this.timer = noteSpeechResumed(this.timer);
    this.command = null;
    await this.syncMic();
    if (this.pendingFinal) { await this.pendingFinal; this.pendingFinal = null; }
    return this.canStartAutomaticReply();
  }
  releaseAutomaticReply(): void {
    this.preparingReply = false;
    if (!this.s.outputPlaying) this.resumeCounting();
    void this.syncMic();
  }

  /** The countdown that reply audio interrupted starts again, from a full wait, unless its words
   *  have been left for Send since. */
  private resumeCounting(): void {
    if (!this.resumeAfterPlayback) return;
    this.resumeAfterPlayback = false;
    if (this.s.mode !== "send" && !this.s.pauseWontSend) this.timer = noteSpeechEnd(this.timer, this.o.now());
  }

  private suppressPlayback = false;
  private stopForPlayback = false;
  private resumeAfterPlayback = false;
  setPlayback(active: boolean): void {
    if (active === this.s.outputPlaying) return;
    this.s.outputPlaying = active;
    if (active) {
      this.suppressPlayback = true;
      this.stopForPlayback ||= this.s.listening || this.s.starting;
      this.resumeAfterPlayback ||= this.timer.phase === "counting";
      this.timer = noteSpeechResumed(this.timer);
      this.command = null;
      this.s.interim = "";
      this.s.speaking = false;
      this.s.levels = [];
    } else this.resumeCounting();
    void this.syncMic();
    this.updateCountdown();
    this.changed();
  }

  /** Words written here before, such as a post that failed, go ahead of the draft (or, with `last`,
   *  after it) and wait for Send, as a failed send's do. */
  handBack(text: string, last = false): void {
    if (!text.trim()) return;
    const draft = last ? joinTranscript(this.s.draft, text) : joinTranscript(text, this.s.draft);
    if (this.utteranceFrom !== null) this.utteranceFrom += draft.length - this.s.draft.length;
    this.s.draft = draft;
    this.command = null;
    this.s.pauseWontSend = true;
    this.timer = noteSpeechResumed(this.timer);
    this.updateCountdown();
    this.o.onDraftReplaced?.(this.s.draft);
    this.changed();
  }

  /** "It was me": the latest held words go into the draft, where they wait for Send; a
   *  countdown already running for the draft stops. */
  claimHeld(): void {
    const held = this.heldTexts.pop();
    if (!held) return;
    const { text } = held;
    this.placed(held.places);
    this.showHeld();
    this.log("held-claimed");
    this.s.draft = joinTranscript(this.s.draft, text);
    this.utteranceFrom = null;
    this.command = null;
    this.s.pauseWontSend = true;
    this.timer = noteSpeechResumed(this.timer);
    this.updateCountdown();
    this.o.onDraftReplaced?.(this.s.draft);
    this.changed();
  }

  dismissHeld(): void {
    if (!this.s.held) return;
    this.clearHeld();
    this.changed();
  }

  private showHeld(): void {
    const n = this.heldTexts.length;
    const latest = this.heldTexts[n - 1];
    this.s.held = latest ? { text: latest.text, count: n, ...(latest.unchecked ? { unchecked: latest.unchecked } : {}) } : null;
  }

  private clearHeld(): void {
    this.heldTexts = [];
    this.s.held = null;
  }

  /**
   * For a composer switching to another conversation: close the mic, wait for the words
   * still being transcribed, then return the draft and clear it, so nothing said for one
   * conversation lands in the next. Speak then listens again unless it was muted; a held
   * push to talk is dropped.
   */
  async handOff(): Promise<string> {
    const wasMuted = this.s.muted;
    this.handingOff = true;
    this.handOffs += 1;
    // A queued send's words go back with the draft; it mustn't send the next one.
    this.dropSend();
    this.s.pttHeld = false;
    this.pttSendPending = false;
    this.hold = null;
    if (this.s.mode === "speak") this.s.muted = true;
    try {
      await this.syncMic();
      if (this.pendingFinal) {
        await this.pendingFinal;
        this.pendingFinal = null;
      }
    } finally {
      this.handingOff = false;
    }
    const draft = this.o.asSent(this.s.draft, "keep");
    this.s.draft = "";
    // Held words were heard in the old conversation.
    this.clearHeld();
    this.utteranceFrom = null;
    this.lastGestureAt = null;
    this.command = null;
    // A failed send's error was about the old conversation.
    if (this.s.problem?.kind === "send") this.s.problem = null;
    this.resumeAfterPlayback = false;
    // A pause from typing in the old conversation must not hold the next one's countdown.
    this.timer = resumeCountdown(noteManualSend(this.timer), this.o.now());
    this.updateCountdown();
    this.o.onDraftReplaced?.("");
    this.s.muted = wasMuted;
    this.changed();
    void this.syncMic();
    return draft;
  }

  /**
   * For a composer giving the mic to another one: like `handOff()`, but the mic is not
   * reopened, and this resolves only once it is closed, so the next composer can open it.
   * The controller is destroyed after. Returns the draft.
   */
  async release(): Promise<string> {
    // Set first: nothing reopens the mic from here (`wantMic`), and nothing re-renders.
    this.destroyed = true;
    const words = await this.handOff();
    this.destroy();
    await this.syncMic();
    return words;
  }

  pttDown(): void {
    if (this.s.mode !== "ptt" || !this.s.available) return;
    this.s.micFailed = false;
    this.asked = true;
    this.s.pttHeld = true;
    // A send on its way is stopped: its words stay in the box, and more can be added to them.
    const stopped = this.pttSendPending || this.resumeAfterPlayback || this.timer.phase === "counting";
    this.pttSendPending = false;
    this.resumeAfterPlayback = false;
    this.timer = noteSpeechResumed(this.timer);
    this.updateCountdown();
    this.hold = { heard: "", downAt: this.o.now(), upAt: null, stopped, before: [...this.finalWaiters] };
    void this.syncMic();
    this.changed();
  }

  pttUp(): void {
    if (this.s.mode !== "ptt" || !this.s.pttHeld) return;
    this.s.pttHeld = false;
    this.pttSendPending = true;
    const hold = this.hold;
    if (hold) hold.upAt = this.o.now();
    void this.syncMic().then(() => this.finishPtt(hold));
    this.changed();
  }

  pttAbandon(): void {
    if (!this.s.pttHeld) return;
    this.hold = null;
    this.s.pttHeld = false;
    this.pttSendPending = false;
    void this.syncMic();
    this.changed();
  }

  openSettings(): void {
    void this.o.backend.openSettings().catch((e) => {
      this.s.problem = toVoiceError(e);
      this.changed();
    });
  }

  /** Re-read permission (e.g. when the window regains focus after System Settings). */
  async refreshStatus(): Promise<void> {
    if (!this.s.available) return;
    try {
      const st = await this.o.backend.status();
      const was = this.s.mic;
      this.s.mic = st.mic;
      this.s.settingsLink = st.settings_link;
      // Retry only when access was just granted; if it already read as granted, the failure
      // has another cause and retrying would loop.
      if (st.mic === "authorized" && was !== "authorized" && this.s.problem && MIC_PROBLEMS.has(this.s.problem.kind)) {
        this.s.problem = null;
        this.s.micFailed = false;
        void this.syncMic();
      }
    } catch {
      // keep the last answer
    }
    this.changed();
  }

  /** Advance the countdown; the composer calls this every 100 ms. */
  tick(): void {
    // Hold a countdown that ends mid-send (it fires once the send settles) or mid-hand-off.
    if (this.sending || this.handingOff || this.s.background) return;
    const now = this.o.now();
    if (this.command?.at != null && now - this.command.at >= SEND_COMMAND_WAIT_MS) {
      this.s.draft = this.s.draft.slice(0, this.s.draft.length - this.command.cut).replace(/[\s,;:]+$/, "");
      this.o.onDraftReplaced?.(this.s.draft);
      if (fillerOnly(this.s.draft)) {
        this.command = null;
        this.log("arm-skipped-short");
        return;
      }
      void this.doSend();
      return;
    }
    if (this.lastGestureAt !== null && now - this.lastGestureAt >= TYPING_SETTLE_MS) {
      this.lastGestureAt = null;
      this.timer = resumeCountdown(this.timer, now);
    }
    // What was attached came off the message: nothing is left to count down to.
    if ((this.s.countdown || this.resumeAfterPlayback) && !this.s.draft.trim() && !this.o.canSendEmpty?.()) {
      this.timer = noteSpeechResumed(this.timer);
      this.resumeAfterPlayback = false;
    }
    const before = this.timer.phase;
    const d = evaluate(this.timer, now);
    this.timer = d.state;
    if (d.action === "fire") this.log("countdown-fire", {}, this.o.thread?.());
    else if (before === "counting" && d.state.phase !== "counting") {
      // Ended by the timer itself (stale after a sleep), not by the user: no cancel line.
      if (d.action === "stale") this.log("countdown-stale");
      this.s.countdown = null;
      this.changed();
      return;
    }
    if (d.action === "fire") {
      void this.doSend();
      return;
    }
    if (this.updateCountdown()) this.changed();
  }

  // ---- backend events ----

  onEvent(e: VoiceEvent): void {
    if (this.suppressPlayback && ["level", "speaking", "interim", "partial", "speech-end"].includes(e.type)) return;
    const now = this.o.now();
    switch (e.type) {
      case "level":
        this.s.levels = [...this.s.levels, { rms: e.rms, speech: this.s.speaking }].slice(-LEVEL_HISTORY);
        break;
      case "speaking":
        this.s.speaking = e.speaking;
        this.log(e.speaking ? "speaking-on" : "speaking-off");
        if (e.speaking) {
          if (this.newSession) this.said = [];
          this.newSession = false;
          this.lastSaid = this.here();
          this.said.push(this.lastSaid);
          this.timer = noteSpeechResumed(this.timer);
          // Hold, don't cancel: only words (a partial) undo the command, not a cough.
          if (this.command) this.command.at = null;
        }
        break;
      case "interim":
        this.log("interim", { words: wordCount(e.text) });
        this.s.interim = e.text.trim();
        break;
      case "partial":
        this.log("partial", { words: wordCount(e.text), ...(e.voice ? { score: Math.round(e.voice.score * 100) } : {}) });
        this.s.interim = "";
        // Not the owner's voice, or a voice is enrolled but the check failed: Speak keeps it out
        // of the draft. Push to talk takes it, since holding the key says who is talking.
        if (this.s.mode === "speak" && e.voice && !e.voice.matched) {
          const unchecked = e.voice.unchecked;
          if (unchecked) this.log("held-unchecked", { words: wordCount(e.text) });
          else this.log("held-not-you", { words: wordCount(e.text), score: Math.round(e.voice.score * 100) });
          this.heldTexts.push({ text: e.text.trim(), ...(unchecked ? { unchecked } : {}), places: this.saidIn() });
          this.showHeld();
          break;
        }
        this.placed();
        this.utteranceFrom ??= this.s.draft.length;
        this.command = null;
        this.s.draft = joinTranscript(this.s.draft, e.text);
        if (this.hold && !this.hold.before.some((w) => this.finalWaiters.includes(w))) this.hold.heard = joinTranscript(this.hold.heard, e.text);
        this.s.pauseWontSend = false;
        this.timer = noteTranscript(this.timer, this.s.draft, now);
        this.o.onDraftReplaced?.(this.s.draft);
        break;
      case "speech-end": {
        this.log("speech-end", { words: wordCount(this.s.draft) });
        // A segment that decoded to nothing leaves no partial: drop its live words.
        this.s.interim = "";
        // One cut at 8 s goes on from where the person is now.
        if (this.said.length > 1 || !this.s.speaking) this.said.shift();
        else this.said = [(this.lastSaid = this.here())];
        // Silero closes a segment at 8 s even mid-sentence; that is not the user going quiet.
        if (this.s.speaking) {
          this.log("arm-skipped-speaking");
          break;
        }
        // In Push to talk only the release starts the countdown, never a pause while it is held.
        if (this.s.mode === "ptt") {
          this.utteranceFrom = null;
          break;
        }
        // A segment that brought no words: the held command waits again from here.
        if (this.command) {
          this.command.at = now;
          break;
        }
        // Only words spoken in this utterance can carry the command, never typed ones.
        const command =
          this.s.mode === "speak" && this.utteranceFrom !== null ? takeSendCommand(this.s.draft, this.utteranceFrom) : null;
        this.utteranceFrom = null;
        if (command !== null) {
          this.log("send-command");
          this.command = { cut: this.s.draft.length - command.length, at: now };
        } else if (this.timer.phase !== "disarmed" && this.s.draft.trim() && tooShortToAutoSend(this.s.draft)) this.log("arm-skipped-short");
        // Words handed back by a failed send, or left from before a long absence, wait for Send
        // unless speech has added to them since.
        else if (this.timer.phase !== "disarmed" && this.s.pauseWontSend) this.log("arm-skipped-handed-back");
        else if (this.timer.phase !== "disarmed" && this.s.draft.trim() && !readsAsRequest(this.s.draft)) this.log("arm-skipped-not-request");
        // A cough with an empty box sends nothing, whatever is attached.
        else if (this.s.draft.trim()) this.timer = noteSpeechEnd(this.timer, now);
        break;
      }
      case "final":
        this.log("final", { words: wordCount(e.text) });
        this.s.speaking = false;
        this.s.interim = "";
        this.said = [];
        for (const w of this.finalWaiters.splice(0)) w();
        break;
      case "warning":
        this.s.problem = { kind: e.kind, message: e.message };
        break;
      case "paused":
        if (e.reason === "lock") this.locked = true;
        this.setBackground(true);
        break;
      case "resumed":
        if (e.reason === "unlock") this.locked = false;
        this.setBackground(!this.o.inFront());
        break;
      case "model-progress":
        this.s.model = { stage: e.stage, fraction: e.total > 0 ? Math.min(1, e.done / e.total) : null };
        break;
      case "error":
        this.s.problem = { kind: "stream", message: e.message };
        // Close the dead stream now; "Try again" opens a fresh one.
        this.s.micFailed = true;
        void this.syncMic();
        break;
    }
    this.updateCountdown();
    this.changed();
  }

  // ---- internals ----

  private enterMode(): void {
    this.armTimer();
    if (this.s.mode !== "send" && this.s.available) {
      if (this.blockedByPermission()) {
        this.s.micFailed = true;
      } else if (this.s.mode === "ptt") {
        void this.prepareModel();
      }
    }
    void this.syncMic();
  }

  private blockedByPermission(): boolean {
    if (this.s.mic === "denied" || this.s.mic === "restricted") {
      this.s.problem = {
        kind: this.s.mic === "denied" ? "mic-denied" : "mic-restricted",
        message:
          this.s.mic === "denied"
            ? "Microphone access is off for Yoke in System Settings."
            : "A device policy (Screen Time or MDM) blocks the microphone.",
      };
      return true;
    }
    return false;
  }

  private async prepareModel(): Promise<void> {
    if (!this.s.model) this.s.model = { stage: "load", fraction: null };
    this.changed();
    try {
      await this.o.backend.prepare();
    } catch (e) {
      this.s.problem = toVoiceError(e);
    }
    this.s.model = null;
    this.changed();
  }

  private wantMic(): boolean {
    if (this.destroyed || !this.s.available || this.s.micFailed || this.s.outputPlaying || this.preparingReply) return false;
    if (this.s.mode === "speak") return !this.s.muted && !this.s.background;
    if (this.s.mode === "ptt") return this.s.pttHeld;
    return false;
  }

  /** Bring the mic in line with `wantMic()`. One start/stop at a time; a change requested while
   *  one is in flight is applied when it finishes. */
  private async syncMic(): Promise<void> {
    if (this.syncing) {
      this.resync = true;
      return this.whenIdle();
    }
    this.syncing = true;
    try {
      do {
        this.resync = false;
        const want = this.wantMic();
        // Speak scores each segment's voice; Push to talk doesn't need to.
        const judge = this.s.mode === "speak";
        const stale = want && this.s.listening && ((judge && !this.judging) || this.stopForPlayback);
        if (want && !this.s.listening) {
          if (this.suppressPlayback && this.pendingFinal) {
            await this.pendingFinal;
            this.pendingFinal = null;
            if (!this.wantMic()) { this.resync = true; continue; }
          }
          this.suppressPlayback = false;
          this.s.starting = true;
          this.changed();
          try {
            this.newSession = true;
            await this.o.backend.start({ judge });
            if (this.asked) used("voice_used");
            this.asked = false;
            this.judging = judge;
            this.s.listening = true;
            if (this.s.problem?.kind !== "silent-mic") this.s.problem = null;
          } catch (e) {
            const err = toVoiceError(e);
            if (err.kind !== "cancelled") {
              this.s.micFailed = true;
              this.s.problem = err;
              if (MIC_PROBLEMS.has(err.kind)) await this.refreshStatus();
            }
          }
          this.s.starting = false;
          this.s.model = null;
        } else if ((!want || stale) && this.s.listening) {
          // A session opened for Push to talk is reopened, so Speak never runs unjudged.
          if (stale) this.resync = true;
          // Registered before stopping: Tauri doesn't order events against command replies.
          const final = this.waitForFinal();
          try {
            await this.o.backend.stop();
            final.expire();
            this.pendingFinal = final.came;
          } catch (e) {
            // A stream error already says why the mic stopped; keep that.
            if (this.s.problem?.kind !== "stream") this.s.problem = toVoiceError(e);
            this.pendingFinal = null;
            final.done();
          }
          this.s.listening = false;
          this.stopForPlayback = false;
          this.s.speaking = false;
          this.s.levels = [];
          if (this.s.problem?.kind === "silent-mic") this.s.problem = null;
        }
        this.changed();
      } while (this.resync);
    } finally {
      this.syncing = false;
      for (const w of this.idleWaiters.splice(0)) w();
    }
  }

  private idleWaiters: (() => void)[] = [];
  /** Whether the open session scores voices (it was opened for Speak). */
  private judging = false;
  private whenIdle(): Promise<void> {
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /** After a push-to-talk release: the mic is closed; once the last words are in, count down to
   *  the send as Speak does after a pause. */
  private async finishPtt(hold: typeof this.hold): Promise<void> {
    // Another press since has a hold of its own.
    const over = () => !this.pttSendPending || this.s.pttHeld || this.hold !== hold;
    if (over()) return;
    const final = this.pendingFinal;
    if (final) {
      await final;
      if (this.pendingFinal === final) this.pendingFinal = null;
    }
    if (over()) return;
    this.pttSendPending = false;
    this.hold = null;
    // The mic failed: it never opened (nothing said; a half-typed draft waits for the next
    // hold), or its stream died mid-hold, leaving a cut-off message in the box to finish.
    if (this.s.micFailed) return;
    // Releasing ⌘ is also a shortcut's last keystroke, so a hold can catch a stray "mm-hmm" or
    // "yeah" said to someone else. Words that thin stay in the box for Send; a hold that heard
    // nothing still counts down to send a typed draft.
    const heard = hold?.heard ?? "";
    if (hold) this.log("ptt-release", { words: wordCount(heard), ms: (hold.upAt ?? this.o.now()) - hold.downAt }, this.o.thread?.());
    if (heard.trim() && tooShortToAutoSend(heard)) {
      this.log("ptt-held-short");
      return;
    }
    // Words a failed send handed back may already have arrived (an unreadable reply isn't a
    // refusal), and ⌘ is every shortcut's modifier: a hold that adds nothing leaves them for Send.
    if (!heard.trim() && this.s.pauseWontSend) {
      this.log("ptt-skipped-handed-back");
      return;
    }
    // A press that only stopped a send: the words wait in the box.
    if (!heard.trim() && hold?.stopped) return;
    const now = this.o.now();
    // Something attached with no words counts down as a finished sentence would.
    const saying = this.s.draft.trim() ? this.s.draft : this.o.canSendEmpty?.() ? "Attached." : "";
    this.timer = noteTranscript(this.timer, saying, now);
    // Under a reply read aloud the countdown doesn't show: it starts once that ends.
    if (this.s.outputPlaying) this.resumeAfterPlayback = !!saying;
    else this.timer = noteSpeechEnd(this.timer, now);
    this.updateCountdown();
    this.changed();
  }

  /** `came` resolves on the next `final` event, or FINAL_WAIT_MS after `expire` if it never
   *  comes. The mic's close is what calls `expire`: transcribing the last words can itself take
   *  longer than that. */
  private waitForFinal(): { came: Promise<void>; expire: () => void; done: () => void } {
    let resolve = () => {};
    let t: ReturnType<typeof setTimeout> | undefined;
    const came = new Promise<void>((r) => (resolve = r));
    const done = () => {
      clearTimeout(t);
      this.finalWaiters = this.finalWaiters.filter((w) => w !== done);
      resolve();
    };
    this.finalWaiters.push(done);
    const expire = () => {
      if (this.finalWaiters.includes(done)) t = setTimeout(done, FINAL_WAIT_MS);
    };
    return { came, expire, done };
  }

  private dropSend(): void {
    this.sendQueued = false;
    this.o.onSendDropped?.();
  }

  /** `queued`: one asked for while another was being sent, whose turn it is now. */
  private async doSend(queued = false): Promise<void> {
    if (this.handingOff) return this.dropSend();
    if (this.sending) {
      if (this.s.draft.trim() || this.o.canSendEmpty?.()) {
        this.sendQueued = true;
        this.o.onSend?.();
      }
      return;
    }
    this.s.draft = this.o.asSent(this.s.draft, "send");
    const text = this.s.draft.trim();
    if (!text && !this.o.canSendEmpty?.()) return this.dropSend();
    if (this.o.waits?.()) {
      this.dropSend();
      this.command = null;
      this.s.pauseWontSend = true;
      this.timer = noteManualSend(this.timer);
      this.updateCountdown();
      this.changed();
      return;
    }
    this.sending = true;
    this.resumeAfterPlayback = false;
    const era = this.handOffs;
    this.s.draft = "";
    this.utteranceFrom = null;
    this.command = null;
    this.s.pauseWontSend = false;
    this.timer = noteManualSend(this.timer);
    this.updateCountdown();
    this.o.onDraftReplaced?.("");
    this.changed();
    if (!queued) this.o.onSend?.(); // Now the box has its size without the words.
    try {
      await this.o.send(text);
      if (era === this.handOffs && this.s.problem?.kind === "send") {
        this.s.problem = null;
        this.changed();
      }
    } catch (e) {
      // Handed off meanwhile: this draft belongs to another conversation now, and the
      // caller's `send` is responsible for the failed words.
      if (era !== this.handOffs) return;
      // Give the words back rather than lose them, and let the user see why before
      // anything is sent again.
      this.dropSend();
      const spoken = this.s.draft;
      this.s.draft = joinTranscript(text, spoken);
      // Words spoken during the send now sit after the handed-back text.
      // (A partial may have set it while `send` was awaited; TypeScript can't see that.)
      const from = this.utteranceFrom as number | null;
      if (from !== null) this.utteranceFrom = from + this.s.draft.length - spoken.length;
      // Words handed back don't auto-send on a pause; only Send (or more speech) moves them.
      this.s.pauseWontSend = true;
      this.o.onDraftReplaced?.(this.s.draft);
      this.s.problem = { kind: "send", message: toVoiceError(e, SEND_FAILED).message };
      this.changed();
    } finally {
      this.sending = false;
      if (this.sendQueued) {
        this.sendQueued = false;
        void this.doSend(true);
      }
    }
  }

  private armTimer(): void {
    // Auto-send is Speak's own switch; letting go of the talk key always asks for the send.
    const on = this.s.mode === "ptt" || (this.s.mode === "speak" && this.s.autoSend && !this.s.muted);
    this.timer = setArmed(this.timer, on);
    this.updateCountdown();
  }

  /** Timeline line for the voice log: an event name and counts, never transcript text. */
  private log(kind: LogEvent, data: LogData = {}, thread?: string): void {
    this.o.backend.log?.(kind, data, thread);
  }

  /** Returns whether the countdown view changed. */
  private updateCountdown(): boolean {
    const now = this.o.now();
    const left = remainingMs(this.timer, now);
    const since = this.command ? now - (this.command.at ?? now) : 0;
    // Away from Yoke the wait is held. Push to talk still shows it, since its bar says nothing else of it.
    const next = this.s.background && this.s.mode !== "ptt"
      ? null
      : this.command
      ? { remainingMs: Math.max(0, SEND_COMMAND_WAIT_MS - since), fraction: Math.max(0, 1 - since / SEND_COMMAND_WAIT_MS), paused: false }
      : Number.isFinite(left)
        ? { remainingMs: left, fraction: remainingFraction(this.timer, now), paused: this.timer.pausedAt !== null }
        : null;
    const prev = this.s.countdown;
    this.s.countdown = next;
    if (!prev && next) this.log("countdown-arm", { ms: Math.round(next.remainingMs) });
    else if (prev && !next && this.timer.phase !== "disarmed" && !this.sending && !this.s.background) this.log("countdown-cancel");
    if (!prev || !next) return prev !== next;
    return (
      prev.paused !== next.paused ||
      Math.ceil(prev.remainingMs / 1000) !== Math.ceil(next.remainingMs / 1000) ||
      Math.abs(prev.fraction - next.fraction) > 0.01
    );
  }

  private changed(): void {
    if (!this.destroyed) this.o.onChange?.(this.s);
  }
}
