// The one read-aloud player: one reply at a time, its paragraphs in order. Starting another
// reply, Stop or Escape ends the current one. Its state (which reply, which paragraph, which
// word) drives the Listen buttons and the follow-along highlight.
import { prepareSpeech, type SpokenParagraph } from "./prepare";
import type { MeterReason, SpeakHandlers, Speaker, SpeechMeter } from "./speaker";

export type PlayerStatus = "idle" | "charging" | "playing" | "refused" | "error";

export type PlayerState = {
  /** The reply being read, or the one a refusal or error is about. */
  key: string | null;
  status: PlayerStatus;
  paragraphs: SpokenParagraph[];
  paragraph: number;
  word: { start: number; len: number } | null;
  /** What to tell the person when a reading couldn't start or broke off. */
  notice: string | null;
};

export const NOTICES: Record<Exclude<MeterReason, "superseded"> | "failed", string> = {
  ai_off: "AI Enabled is off on this Mac.",
  no_credits: "Credit-based AI is paused: no credits left. It resumes when credits are added.",
  unavailable: "Can't read your credits. Try again shortly.",
  // The charge is spent when speech fails partway, so the failure is always said.
  failed: "Couldn't read this reply aloud.",
};

export type PlayOptions = { voice?: string | null; rate?: number };

export type Player = {
  readonly state: PlayerState;
  play(key: string, body: Element, options?: PlayOptions): Promise<void>;
  stop(): void;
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
  const listeners = new Set<(s: PlayerState) => void>();
  const set = (next: PlayerState) => {
    state = next;
    for (const fn of [...listeners]) fn(state);
  };

  const halt = () => {
    generation++;
    if (state.status === "playing" || state.status === "charging") speaker.stop();
  };

  function speakFrom(gen: number, index: number, options: Required<PlayOptions>) {
    if (gen !== generation) return;
    if (index >= state.paragraphs.length) {
      set(IDLE);
      return;
    }
    set({ ...state, status: "playing", paragraph: index, word: null });
    const fail = () => {
      if (gen !== generation) return;
      generation++;
      speaker.stop();
      set({ ...state, status: "error", word: null, notice: NOTICES.failed });
    };
    const on: SpeakHandlers = {
      word: (start, len) => {
        if (gen === generation && state.paragraph === index) set({ ...state, word: { start, len } });
      },
      done: () => {
        if (gen === generation && state.paragraph === index) speakFrom(gen, index + 1, options);
      },
      error: (message) => {
        console.error("read aloud", message);
        fail();
      },
    };
    try {
      const last = index === state.paragraphs.length - 1;
      speaker.speak({ text: state.paragraphs[index].text, voice: options.voice, rate: options.rate, reply: state.key ?? "", last }, on);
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
      const paragraphs = prepareSpeech(body);
      if (!paragraphs.length) {
        set(IDLE);
        return;
      }
      set({ ...IDLE, key, status: "charging", paragraphs });
      let reply;
      try {
        reply = await meter.authorize({ speaker: speaker.id, operation: "read_reply", chars: chars(paragraphs), reply: key });
      } catch (err) {
        console.error("read aloud charge", err);
        reply = { ok: false, reason: "unavailable" } as const;
      }
      if (gen !== generation) return;
      if (!reply.ok) {
        if (reply.reason === "superseded") set(IDLE);
        else set({ ...state, status: "refused", notice: NOTICES[reply.reason] });
        return;
      }
      speakFrom(gen, 0, { voice: options.voice ?? null, rate: options.rate ?? 1 });
    },
    stop() {
      halt();
      set(IDLE);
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
