// The voice backend as the UI sees it: the `voice_*` Tauri commands and the `voice://event`
// channel (see src-tauri/src/voice/mod.rs). An interface so tests and the browser mock can
// supply their own.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { called } from "../called";

export type MicAuth = "not-determined" | "denied" | "restricted" | "authorized";

export interface VoiceStatus {
  available: boolean;
  mic: MicAuth;
  /** System Settings lists Yoke under Microphone, so a link there leads somewhere. */
  settings_link: boolean;
  model_ready: boolean;
  model_loaded: boolean;
  listening: boolean;
}

export type VoiceEvent =
  | { type: "level"; rms: number }
  | { type: "speaking"; speaking: boolean }
  /** `voice`: how the segment scored against the owner's voiceprint; absent when there is none
   *  or the segment was too short to judge. */
  | { type: "partial"; text: string; voice?: VoiceMatch }
  /** The words of the stretch still being spoken, so far; replaced by the next interim or partial. */
  | { type: "interim"; text: string }
  | { type: "speech-end" }
  | { type: "final"; text: string }
  | { type: "warning"; kind: string; message: string }
  | { type: "model-progress"; stage: "download" | "unpack" | "verify"; done: number; total: number }
  | { type: "error"; message: string }
  /** The screen locked or the Mac is going to sleep; focus coming back resumes. */
  | { type: "paused"; reason: "lock" | "sleep" }
  /** The Mac woke or unlocked: Speak resumes if Yoke's window is in front and nothing's locked. */
  | { type: "resumed"; reason: "wake" | "unlock" };

export type Unchecked = "model" | "measure";

export interface VoiceMatch {
  score: number;
  matched: boolean;
  /** Set when a voice is enrolled but this segment couldn't be checked; it is never matched.
   *  "model": the model is missing or won't load. "measure": it measured nothing this time. */
  unchecked?: Unchecked;
}

export interface VoiceError {
  kind: string;
  message: string;
}

export interface VoiceBackend {
  /** Rejects when this build has no voice (cargo feature `voice` off). */
  status(): Promise<VoiceStatus>;
  prepare(): Promise<void>;
  /** Opens the mic; resolves with the input device's name. `judge`: score each segment against
   *  the owner's voiceprint (Speak). */
  start(opts?: { judge?: boolean }): Promise<string>;
  /** Closes the mic; resolves after the last `partial` and `final`. */
  stop(): Promise<string>;
  openSettings(): Promise<void>;
  onEvent(cb: (e: VoiceEvent) => void): Promise<() => void>;
  /** Append a line to the voice timeline log. Best effort; names, counts and the id of the
   *  thread a send went to, never words. */
  log?(kind: string, data: Partial<Record<string, number>>, thread?: string): void;
}

export const VOICE_EVENT = "voice://event";

/** What a failed send says when the error itself has nothing readable. */
export const SEND_FAILED = "It didn't send.";

/** Any thrown value as a voice error with something readable to show. */
export function toVoiceError(e: unknown, fallback = "It didn't work."): VoiceError {
  const shown = (m: unknown) => (typeof m === "string" && m.trim() ? m : fallback);
  if (e && typeof e === "object" && "message" in e) {
    const kind = "kind" in e ? String((e as VoiceError).kind) : "failed";
    return { kind, message: shown((e as { message: unknown }).message) };
  }
  return { kind: "failed", message: shown(e) };
}

/** What a session of the mic says: only the composer that opened it hears these. */
const SESSION_EVENTS = new Set<VoiceEvent["type"]>(["level", "speaking", "partial", "interim", "speech-end", "final", "warning", "error"]);
/** How long a closed session's last words are waited for before another composer may open the mic. */
const LAST_WORDS_MS = 3000;
/** How long a composer waits for another to let go of the mic. */
const TURN_MS = 5000;

/** The one mic, held by one composer from its start until its last words are in. */
interface Session {
  owner: object;
  stopping: boolean;
  ended: Promise<void>;
  end(): void;
}
let session: Session | null = null;
/** Who opened the mic last: words later than the wait above are still theirs. */
let lastOwner: object | null = null;

function openSession(owner: object): Session {
  let done = () => {};
  const mine: Session = {
    owner,
    stopping: false,
    ended: new Promise<void>((r) => (done = r)),
    end() {
      if (session === mine) session = null;
      done();
    },
  };
  lastOwner = owner;
  return (session = mine);
}

export function tauriVoiceBackend(): VoiceBackend {
  const me = {};
  /** Moves on with each start and stop, so a start still waiting its turn knows it was cancelled. */
  let turn = 0;
  let listening = 0;
  const myTurn = async () => {
    const mine = ++turn;
    while (session && session.owner !== me) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, no) => {
        timer = setTimeout(() => no({ kind: "busy", message: "The mic is still in use in another message box." }), TURN_MS);
      });
      try {
        await Promise.race([session.ended, late]);
      } finally {
        clearTimeout(timer);
      }
      if (turn !== mine) throw { kind: "cancelled", message: "stopped before the microphone opened" };
    }
  };
  const call = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    try {
      const result = await invoke<T>(cmd, args);
      called(cmd, result);
      return result;
    } catch (e) {
      throw toVoiceError(e);
    }
  };
  return {
    status: () => call<VoiceStatus>("voice_status"),
    prepare: () => call<void>("voice_prepare"),
    start: async (opts) => {
      await myTurn();
      const mine = openSession(me);
      try {
        return await call<string>("voice_start", { judge: opts?.judge ?? false });
      } catch (e) {
        mine.end();
        throw e;
      }
    },
    stop: async () => {
      turn += 1;
      const mine = session;
      // Another composer's mic isn't this one's to close.
      if (mine && mine.owner !== me) return "";
      if (mine) mine.stopping = true;
      try {
        return await call<string>("voice_stop");
      } finally {
        // With no one left to hear them, there are no last words to wait for.
        if (listening) setTimeout(() => mine?.end(), LAST_WORDS_MS);
        else mine?.end();
      }
    },
    openSettings: () => call<void>("voice_open_settings"),
    onEvent: async (cb) => {
      const unlisten = await listen<VoiceEvent>(VOICE_EVENT, ({ payload }) => {
        const owner = session?.owner ?? lastOwner;
        if (owner && owner !== me && SESSION_EVENTS.has(payload.type)) return;
        const mine = session;
        cb(payload);
        if (payload.type === "final" && mine?.stopping) mine.end();
      });
      listening += 1;
      return () => {
        listening -= 1;
        unlisten();
      };
    },
    log: (kind, data, thread) => void invoke("voice_log", { kind, data, ...(thread ? { thread } : {}) }).catch(() => {}),
  };
}
