// Voice input state for one composer, free of DOM so it can be tested with a fake backend and
// clock. The composer renders `view()` and forwards user actions here.
//
// Modes:
// - send:  mic closed; Enter or the Send button sends.
// - ptt:   mic closed at rest; held ⌘ opens it; release sends once the last words are in.
// - speak: mic open; after you go quiet a countdown runs (scaled by how finished the sentence
//          sounds) and then sends. Talking or typing cancels it; Auto-send off disables it.
import {
  evaluate,
  initialState,
  noteHandEdit,
  noteManualSend,
  noteSpeechEnd,
  noteSpeechResumed,
  noteTranscript,
  remainingFraction,
  remainingMs,
  setArmed,
  type AutoSendState,
} from "./upstream/autoSendTimer";
import { SEND_FAILED, toVoiceError, type MicAuth, type VoiceBackend, type VoiceError, type VoiceEvent } from "./backend";

export type Mode = "send" | "ptt" | "speak";
export const MODES: Mode[] = ["send", "ptt", "speak"];
export const LEVEL_HISTORY = 48;
/** How long a push-to-talk release waits for the last words before sending what it has. */
export const FINAL_WAIT_MS = 8_000;

export interface LevelSample {
  rms: number;
  speech: boolean;
}

export interface ModelProgress {
  stage: "download" | "unpack" | "verify" | "load";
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
  starting: boolean;
  listening: boolean;
  speaking: boolean;
  pttHeld: boolean;
  /** Recent mic levels, oldest first; `speech` marks readings taken while speech was detected. */
  levels: LevelSample[];
  draft: string;
  /** Words still being spoken, shown after the draft until a pause commits them. */
  interim: string;
  /** The draft was typed or handed back by a failed send: a pause won't send it, only Send
   *  or more speech will. */
  pauseWontSend: boolean;
  countdown: { remainingMs: number; fraction: number } | null;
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
  onChange?: (v: VoiceView) => void;
  /** Called when the draft changes from outside the text box (a partial, or a send); the
   *  composer replaces the box's text and puts the caret at the end. */
  onDraftReplaced?: (draft: string) => void;
  now?: () => number;
  prefs?: Prefs;
}

const MODE_KEY = "yoke.voice.mode";
const AUTO_KEY = "yoke.voice.autoSend";
const MIC_PROBLEMS = new Set(["mic-denied", "mic-restricted", "mic-unanswered"]);

/** A draft shorter than this many words never auto-sends: a stray "okay" or a cough the
 *  transcriber turned into a word stays in the box for the user to send or clear. */
export const MIN_AUTO_SEND_WORDS = 2;

export function wordCount(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

export function tooShortToAutoSend(draft: string): boolean {
  return wordCount(draft) < MIN_AUTO_SEND_WORDS;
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
  "arm-skipped-typed",
  "countdown-arm",
  "countdown-cancel",
  "countdown-fire",
  "countdown-stale",
] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];
export const LOG_FIELDS = ["words", "ms"] as const;
export type LogData = Partial<Record<(typeof LOG_FIELDS)[number], number>>;

/** What `text` adds after its leading words line up with `taken` (ignoring case, punctuation
 *  and punctuation-only tokens); null when they don't, so it can't be placed. Interims are cut
 *  mid-utterance and later decodes revise them, so one taken word may differ, and the last may
 *  be the start of a longer word ("ta" for "talk"): then `rest` begins with the whole word and
 *  `cut` is the fragment it replaces. */
export function afterTaken(text: string, taken: string): { rest: string; cut: string } | null {
  const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const raw = taken.split(/\s+/).filter((x) => norm(x));
  const t = raw.map(norm);
  const all = text.trim().split(/\s+/).filter(Boolean);
  const at = all.flatMap((x, i) => (norm(x) ? [i] : []));
  if (at.length < t.length) return null;
  const last = t.length - 1;
  const partial = last >= 0 && norm(all[at[last]]) !== t[last] && norm(all[at[last]]).startsWith(t[last]);
  const differ = t.filter((x, i) => x !== norm(all[at[i]]) && !(i === last && partial)).length;
  if (differ > Math.min(1, last)) return null;
  const from = partial ? at[last] : t.length ? at[last] + 1 : 0;
  return { rest: all.slice(from).join(" "), cut: partial ? raw[last] : "" };
}

/** `base` with `a.rest` placed after it, the cut-off fragment it completes removed. */
function placeAfter(base: string, a: { rest: string; cut: string }): string {
  const b = a.cut && base.trimEnd().endsWith(a.cut) ? base.trimEnd().slice(0, -a.cut.length) : base;
  return joinTranscript(b, a.rest);
}

export function joinTranscript(draft: string, text: string): string {
  const t = text.trim();
  if (!t) return draft;
  if (!draft.trim()) return t;
  return /\s$/.test(draft) ? draft + t : `${draft} ${t}`;
}

export class VoiceController {
  private o: Required<Omit<ControllerOptions, "onChange" | "onDraftReplaced" | "prefs">> &
    Pick<ControllerOptions, "onChange" | "onDraftReplaced" | "prefs">;
  private s: VoiceView;
  private timer: AutoSendState = initialState();
  private unlisten: (() => void) | null = null;
  private syncing = false;
  private resync = false;
  /** Set after a failed start so the mic isn't retried in a loop; cleared by a user action. */
  private micFailed = false;
  private pttSendPending = false;
  /** A send is in flight. Another one asked for meanwhile runs when it settles (if it
   *  succeeded), sending the draft as it stands then, as pressing Send would. */
  private sending = false;
  private sendQueued = false;
  /** `handOff()` is waiting for the last words: nothing is sent from this draft. */
  private handingOff = false;
  /** Bumped by each hand-off; a send that settles in a later one doesn't touch the draft. */
  private handOffs = 0;
  private finalWaiters: (() => void)[] = [];
  private pendingFinal: Promise<void> | null = null;
  /** Interim words of the open segment already taken into the draft or a send (by typing over
   *  them or pressing Send). Its later interims and its partial add only what follows them. */
  private taken: string | null = null;
  private destroyed = false;

  constructor(opts: ControllerOptions) {
    this.o = { now: () => Date.now(), ...opts };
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
      starting: false,
      listening: false,
      speaking: false,
      pttHeld: false,
      levels: [],
      draft: "",
      interim: "",
      pauseWontSend: false,
      countdown: null,
    };
  }

  view(): VoiceView {
    return this.s;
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

  setMode(mode: Mode): void {
    if (mode !== "send" && !this.s.available) return;
    if (mode === this.s.mode) return;
    this.s.mode = mode;
    this.s.pttHeld = false;
    this.s.muted = false;
    this.micFailed = false;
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

  /** The mic button: in Send it switches to Speak; in Speak it mutes and unmutes; after a
   *  failed start it retries. */
  micButton(): void {
    if (!this.s.available) return;
    if (this.s.mode === "send") return this.setMode("speak");
    if (this.micFailed || (this.s.problem && MIC_PROBLEMS.has(this.s.problem.kind))) return this.retry();
    if (this.s.mode === "speak") {
      this.s.muted = !this.s.muted;
      this.armTimer();
      void this.syncMic();
      this.changed();
    }
  }

  /** "Try again" after an error: reopen the mic (and reload the model in Push to talk). */
  retry(): void {
    if (!this.s.available) return;
    this.s.problem = null;
    this.micFailed = false;
    if (this.s.mode === "ptt") void this.prepareModel();
    void this.refreshStatus().then(() => this.syncMic());
    this.changed();
  }

  /** The textarea changed by typing. Typing cancels a running countdown. */
  typed(text: string): void {
    // An edit takes the box as it stands, words still being spoken included.
    this.take();
    this.s.draft = text;
    this.s.pauseWontSend = text.trim() !== "";
    const now = this.o.now();
    this.timer = noteSpeechResumed(noteHandEdit(noteTranscript(this.timer, text, now)));
    this.updateCountdown();
    this.changed();
  }

  sendNow(): void {
    void this.doSend();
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
    this.sendQueued = false;
    this.s.pttHeld = false;
    this.pttSendPending = false;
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
    const draft = this.s.draft;
    this.s.draft = "";
    // A failed send's error was about the old conversation.
    if (this.s.problem?.kind === "send") this.s.problem = null;
    this.timer = noteManualSend(this.timer);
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
    this.micFailed = false;
    this.s.pttHeld = true;
    this.pttSendPending = false;
    void this.syncMic();
    this.changed();
  }

  pttUp(): void {
    if (this.s.mode !== "ptt" || !this.s.pttHeld) return;
    this.s.pttHeld = false;
    this.pttSendPending = true;
    void this.syncMic().then(() => this.finishPtt());
    this.changed();
  }

  pttAbandon(): void {
    if (!this.s.pttHeld) return;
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
        this.micFailed = false;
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
    if (this.sending || this.handingOff) return;
    const before = this.timer.phase;
    const d = evaluate(this.timer, this.o.now());
    this.timer = d.state;
    if (d.action === "fire") this.log("countdown-fire");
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
    const now = this.o.now();
    switch (e.type) {
      case "level":
        this.s.levels = [...this.s.levels, { rms: e.rms, speech: this.s.speaking }].slice(-LEVEL_HISTORY);
        break;
      case "speaking":
        this.s.speaking = e.speaking;
        this.log(e.speaking ? "speaking-on" : "speaking-off");
        if (e.speaking) this.timer = noteSpeechResumed(this.timer);
        break;
      case "interim":
        this.log("interim", { words: wordCount(e.text) });
        if (this.taken === null) {
          this.s.interim = e.text.trim();
          this.o.onDraftReplaced?.(joinTranscript(this.s.draft, this.s.interim));
        } else {
          const a = afterTaken(e.text, this.taken) ?? { rest: "", cut: "" };
          this.s.interim = a.rest;
          this.o.onDraftReplaced?.(placeAfter(this.s.draft, a));
        }
        break;
      case "partial": {
        this.log("partial", { words: wordCount(e.text) });
        this.s.interim = "";
        const a = this.taken === null ? { rest: e.text, cut: "" } : (afterTaken(e.text, this.taken) ?? { rest: "", cut: "" });
        this.taken = null;
        // Nothing new (only words already taken, or noise that decoded to nothing): the draft
        // and the countdown stay as the user left them.
        if (a.rest.trim()) {
          this.s.draft = placeAfter(this.s.draft, a);
          this.s.pauseWontSend = false;
          this.timer = noteTranscript(this.timer, this.s.draft, now);
        }
        this.o.onDraftReplaced?.(this.s.draft);
        break;
      }
      case "speech-end":
        this.log("speech-end", { words: wordCount(this.s.draft) });
        this.taken = null;
        if (this.s.interim) {
          // The segment decoded to nothing: drop the words that stood in for it.
          this.s.interim = "";
          this.o.onDraftReplaced?.(this.s.draft);
        }
        // Silero closes a segment at 8 s even mid-sentence; that is not the user going quiet.
        if (this.s.speaking) this.log("arm-skipped-speaking");
        else if (this.timer.phase !== "disarmed" && this.s.draft.trim() && tooShortToAutoSend(this.s.draft)) this.log("arm-skipped-short");
        // Typed (or handed-back) words wait for Send unless speech has added to them since.
        else if (this.timer.phase !== "disarmed" && this.s.pauseWontSend) this.log("arm-skipped-typed");
        else this.timer = noteSpeechEnd(this.timer, now);
        break;
      case "final":
        this.log("final", { words: wordCount(e.text) });
        this.s.speaking = false;
        this.taken = null;
        if (this.s.interim) {
          this.s.interim = "";
          this.o.onDraftReplaced?.(this.s.draft);
        }
        for (const w of this.finalWaiters.splice(0)) w();
        break;
      case "warning":
        this.s.problem = { kind: e.kind, message: e.message };
        break;
      case "model-progress":
        this.s.model = { stage: e.stage, fraction: e.total > 0 ? Math.min(1, e.done / e.total) : null };
        break;
      case "error":
        this.s.problem = { kind: "stream", message: e.message };
        // Close the dead stream now; "Try again" opens a fresh one.
        this.micFailed = true;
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
        this.micFailed = true;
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
    if (this.destroyed || !this.s.available || this.micFailed) return false;
    if (this.s.mode === "speak") return !this.s.muted;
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
        if (want && !this.s.listening) {
          this.s.starting = true;
          this.changed();
          try {
            await this.o.backend.start();
            this.s.listening = true;
            if (this.s.problem?.kind !== "silent-mic") this.s.problem = null;
          } catch (e) {
            const err = toVoiceError(e);
            if (err.kind !== "cancelled") {
              this.micFailed = true;
              this.s.problem = err;
              if (MIC_PROBLEMS.has(err.kind)) await this.refreshStatus();
            }
          }
          this.s.starting = false;
          this.s.model = null;
        } else if (!want && this.s.listening) {
          // Registered before stopping: Tauri doesn't order events against command replies.
          const final = this.waitForFinal();
          try {
            await this.o.backend.stop();
            this.pendingFinal = final;
          } catch (e) {
            // A stream error already says why the mic stopped; keep that.
            if (this.s.problem?.kind !== "stream") this.s.problem = toVoiceError(e);
            this.pendingFinal = null;
          }
          this.s.listening = false;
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
  private whenIdle(): Promise<void> {
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /** After a push-to-talk release: the mic is closed; send once the last words are in. */
  private async finishPtt(): Promise<void> {
    if (!this.pttSendPending || this.s.pttHeld) return;
    if (this.pendingFinal) {
      await this.pendingFinal;
      this.pendingFinal = null;
    }
    if (!this.pttSendPending || this.s.pttHeld) return;
    this.pttSendPending = false;
    await this.doSend();
  }

  /** Resolves on the next `final` event, or after FINAL_WAIT_MS if it never comes. */
  private waitForFinal(): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, FINAL_WAIT_MS);
      this.finalWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  private async doSend(): Promise<void> {
    if (this.handingOff) return;
    if (this.sending) {
      this.sendQueued = true;
      return;
    }
    // Send what the box shows, words still being spoken included.
    if (this.s.interim) this.s.draft = joinTranscript(this.s.draft, this.s.interim);
    this.take();
    const text = this.s.draft.trim();
    if (!text) return;
    this.sending = true;
    const era = this.handOffs;
    this.s.draft = "";
    this.s.pauseWontSend = false;
    this.timer = noteManualSend(this.timer);
    this.updateCountdown();
    this.o.onDraftReplaced?.("");
    this.changed();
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
      this.sendQueued = false;
      this.s.draft = joinTranscript(text, this.s.draft);
      // Words handed back don't auto-send on a pause; only Send (or more speech) moves them.
      this.s.pauseWontSend = true;
      this.o.onDraftReplaced?.(this.s.draft);
      this.s.problem = { kind: "send", message: toVoiceError(e, SEND_FAILED).message };
      this.changed();
    } finally {
      this.sending = false;
      if (this.sendQueued) {
        this.sendQueued = false;
        void this.doSend();
      }
    }
  }

  private armTimer(): void {
    const on = this.s.mode === "speak" && this.s.autoSend && !this.s.muted;
    this.timer = setArmed(this.timer, on);
    this.updateCountdown();
  }

  /** The live words on screen become part of the draft or send; remember them so the segment's
   *  later text adds only what follows. */
  private take(): void {
    if (!this.s.interim) return;
    this.taken = joinTranscript(this.taken ?? "", this.s.interim);
    this.s.interim = "";
  }

  /** Timeline line for the voice log: an event name and counts, never transcript text. */
  private log(kind: LogEvent, data: LogData = {}): void {
    this.o.backend.log?.(kind, data);
  }

  /** Returns whether the countdown view changed. */
  private updateCountdown(): boolean {
    const now = this.o.now();
    const left = remainingMs(this.timer, now);
    const next = Number.isFinite(left) ? { remainingMs: left, fraction: remainingFraction(this.timer, now) } : null;
    const prev = this.s.countdown;
    this.s.countdown = next;
    if (!prev && next) this.log("countdown-arm", { ms: Math.round(next.remainingMs) });
    else if (prev && !next && this.timer.phase !== "disarmed" && !this.sending) this.log("countdown-cancel");
    if (!prev || !next) return prev !== next;
    return Math.ceil(prev.remainingMs / 1000) !== Math.ceil(next.remainingMs / 1000) || Math.abs(prev.fraction - next.fraction) > 0.01;
  }

  private changed(): void {
    if (!this.destroyed) this.o.onChange?.(this.s);
  }
}
