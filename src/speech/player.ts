// The one read-aloud player: one reply at a time, its paragraphs in order. Starting another
// reply, Stop or Escape ends the current one. Its state (which reply, which paragraph, which
// word) drives the Listen buttons and the follow-along highlight.
import { prepareSpeech, type SpokenParagraph } from "./prepare";
import type { MeterReason, MeterRefusal, SpeakHandlers, Speaker, SpeechMeter } from "./speaker";
import { AI_OFF_NOTICE, CREDITS_UNREADABLE_NOTICE, NO_CREDITS_NOTICE, VERIFY_EMAIL_NOTICE } from "../aiSettings";
import { PLAY_FAILED_NOTICE, TOO_LONG_NOTICE } from "./charge";

export type PlayerStatus = "idle" | "charging" | "playing" | "refused" | "error";

export type PlayerState = {
  /** The reply being read, or the one a refusal or error is about. */
  key: string | null;
  status: PlayerStatus;
  muted?: boolean;
  paragraphs: SpokenParagraph[];
  paragraph: number;
  word: { start: number; len: number } | null;
  level?: { sequence: number; value: number };
  /** What to tell the person when a reading couldn't start or broke off. */
  notice: string | null;
  /** Set when Stop or Escape ended a reading, rather than its last paragraph. */
  stopped?: boolean;
};

export const NOTICES: Record<MeterReason | "failed", string> = {
  ai_off: AI_OFF_NOTICE,
  no_credits: NO_CREDITS_NOTICE,
  verify_email: VERIFY_EMAIL_NOTICE,
  unavailable: CREDITS_UNREADABLE_NOTICE,
  too_long: TOO_LONG_NOTICE,
  // The charge is spent when speech fails partway, so the failure is always said.
  failed: PLAY_FAILED_NOTICE,
};

export type Voice = { voice: string | null; rate: number };
/** `voice` is read before each paragraph, so a voice or speed changed mid-reply applies from the
 *  next one. Without it, the speaker's default voice at normal speed. */
export type PlayOptions = { voice?: () => Voice; knownNoCredits?: boolean; muted?: boolean; redact?: boolean };
const DEFAULT_VOICE = (): Voice => ({ voice: null, rate: 1 });

export type Player = {
  readonly state: PlayerState;
  play(key: string, body: Element, options?: PlayOptions): Promise<void>;
  stop(): void;
  setMuted(muted: boolean): void;
  subscribe(fn: (s: PlayerState) => void): () => void;
  /** Escape stops a reading; returns the unbind. */
  bindKeys(target: Document): () => void;
};

export const IDLE: PlayerState = { key: null, status: "idle", paragraphs: [], paragraph: 0, word: null, notice: null };

/** Spoken length in characters (code points), as the meter charges it. */
const chars = (ps: SpokenParagraph[]) => ps.reduce((n, p) => n + [...p.text].length, 0);

export function createPlayer({ speaker, meter }: { speaker: Speaker; meter: SpeechMeter }): Player {
  let state: PlayerState = IDLE;
  // Each play or stop starts a new generation; events and answers from an older one are dropped.
  let generation = 0;
  let levelSequence = 0;
  const listeners = new Set<(s: PlayerState) => void>();
  let liveVoice = DEFAULT_VOICE;
  let resumeOffset = 0;
  const set = (next: PlayerState) => {
    state = next;
    for (const fn of [...listeners]) fn(state);
  };

  const halt = () => {
    generation++;
    if (state.status === "playing" || state.status === "charging") speaker.stop();
  };

  function refuse(refusal: MeterRefusal) {
    set({ ...state, status: "refused", word: null, notice: refusal.reason === "stopped" ? refusal.notice : NOTICES[refusal.reason] });
  }

  function speakFrom(gen: number, index: number, voiceOf: () => Voice, offset = 0) {
    if (gen !== generation) return;
    if (index >= state.paragraphs.length) {
      set(IDLE);
      return;
    }
    resumeOffset = offset;
    // Once started, the reply stays active through paragraph gaps and mute restarts.
    set({ ...state, status: speaker.waitsForStart && state.status !== "playing" ? "charging" : "playing", paragraph: index, word: null });
    const fail = () => {
      if (gen !== generation) return;
      generation++;
      speaker.stop();
      set({ ...state, status: "error", word: null, notice: NOTICES.failed });
    };
    const on: SpeakHandlers = {
      started: () => {
        if (gen === generation && state.paragraph === index) set({ ...state, status: "playing" });
      },
      level: (value) => {
        if (gen === generation && state.paragraph === index && Number.isFinite(value)) {
          set({ ...state, level: { sequence: ++levelSequence, value: Math.max(0, Math.min(1, value)) } });
        }
      },
      word: (start, len) => {
        if (gen === generation && state.paragraph === index) set({ ...state, word: { start: offset + start, len } });
      },
      done: () => {
        if (gen === generation && state.paragraph === index) speakFrom(gen, index + 1, voiceOf);
      },
      refused: (refusal) => {
        if (gen !== generation) return;
        generation++;
        speaker.stop();
        refuse(refusal);
      },
      error: (message) => {
        console.error("read aloud", message);
        fail();
      },
    };
    try {
      const last = index === state.paragraphs.length - 1;
      const { voice, rate } = voiceOf();
      const { text, naturalText } = state.paragraphs[index];
      speaker.speak({ text: text.slice(offset), ...(offset === 0 ? { naturalText } : {}), voice, rate, reply: state.key ?? "", last, ...(state.muted ? { muted: true } : {}) }, on);
    } catch (err) {
      console.error("read aloud", err);
      fail();
    }
  }

  const api: Player = {
    get state() {
      return state;
    },
    async play(key, body, options = {}) {
      halt();
      const gen = generation;
      const paragraphs = prepareSpeech(body).map(p => options.redact ? { ...p, text: p.naturalText ?? p.text } : p);
      if (!paragraphs.length) {
        set(IDLE);
        return;
      }
      liveVoice = options.voice ?? DEFAULT_VOICE;
      set({ ...IDLE, key, status: "charging", paragraphs, ...(options.muted ? { muted: true } : {}) });
      if (options.knownNoCredits) {
        refuse({ ok: false, reason: "no_credits" });
        return;
      }
      let reply;
      try {
        reply = await meter.authorize({ speaker: speaker.id, operation: "read_reply", chars: chars(paragraphs), reply: key });
      } catch (err) {
        console.error("read aloud charge", err);
        reply = { ok: false, reason: "unavailable" } as const;
      }
      if (gen !== generation) return;
      if (!reply.ok) {
        refuse(reply);
        return;
      }
      speakFrom(gen, 0, liveVoice);
    },
    setMuted(muted) {
      if (!!state.muted === muted) return;
      const from = Math.max(0, Math.min(state.paragraphs[state.paragraph]?.text.length ?? 0, state.word?.start ?? resumeOffset));
      set({ ...state, muted });
      const inPlace = (state.status === "playing" || state.status === "charging") && speaker.setMuted?.(muted);
      if (state.status === "playing" && !inPlace) speakFrom(++generation, state.paragraph, liveVoice, from);
    },
    stop() {
      const reading = state.status === "playing" || state.status === "charging";
      halt();
      set(reading ? { ...IDLE, stopped: true } : IDLE);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    bindKeys(target) {
      // Only while reading, and not when something else already handled this Escape.
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape" && !e.defaultPrevented && (state.status === "playing" || state.status === "charging")) api.stop();
      };
      target.addEventListener("keydown", onKey);
      return () => target.removeEventListener("keydown", onKey);
    },
  };
  return api;
}
