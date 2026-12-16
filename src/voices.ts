// Read-aloud choices (voices.json) and the Mac's voices, loaded once for the player.
import { call, render } from "./app";
import { SOON } from "./renderSoon";
import type { AiStatus } from "./aiSettings";
import { pickableVoices, resolveSpeed, resolveVoice, type MacVoice, type VoiceChoices } from "./voiceLogic";

const AI_MS = 30_000;
const RETRY_MS = 60_000;

export const voices = {
  choices: null as VoiceChoices | null,
  /** The Mac's voices; empty when this build has no speech engine. */
  list: null as MacVoice[] | null,
  ai: null as AiStatus | null,
  aiAt: 0,
  loading: false,
  failedAt: 0,
};

/** Speaks a fixed line in a voice, for ▶ and Test voice. The read-aloud player sets it, and
 *  until it does nothing can be read aloud, so the menus offer no voices. */
type Preview = (voice: string | null, rate: number) => void;
let preview: Preview | null = null;

/** Sent on the document when the preview is set or cleared, for views that don't redraw with render(). */
export const VOICE_PREVIEW_CHANGED = "yoke-voice-preview";

export function setVoicePreview(fn: Preview | null) {
  preview = fn;
  document.dispatchEvent(new Event(VOICE_PREVIEW_CHANGED));
  render();
}

export function voicePreview(): Preview | null {
  return preview;
}

/** Rejects when the voices can't be read, so a failed read is retried rather than kept as none. */
function macVoices(): Promise<MacVoice[]> {
  return call<MacVoice[]>("tts_voices").then((l) => pickableVoices(l ?? []));
}

// The latest load of the choices and voices; it settles whether it succeeds or fails.
let voicesLoad: Promise<void> = Promise.resolve();

/** Load the choices and voices once (again a minute after a failure), and AI Enabled every
 *  half minute while it is asked. Settles when the load under way, if any, has. */
export function ensureVoices(now = Date.now()): Promise<void> {
  if (now - voices.aiAt >= AI_MS) {
    voices.aiAt = now;
    call<AiStatus>("ai_status").then(
      (s) => {
        const changed = voices.ai?.enabled !== s?.enabled;
        voices.ai = s;
        if (changed) render(SOON);
      },
      () => {},
    );
  }
  if (voices.loading || (voices.choices && voices.list) || now - voices.failedAt < RETRY_MS) return voicesLoad;
  voices.loading = true;
  // Each part applies on its own; only a part that failed is read again.
  const choices = voices.choices ? Promise.resolve(voices.choices) : call<VoiceChoices>("voices_get");
  const list = voices.list ? Promise.resolve(voices.list) : macVoices();
  voicesLoad = Promise.allSettled([choices, list]).then(([c, l]) => {
    voices.loading = false;
    if (c.status === "fulfilled") voices.choices = c.value ?? { voices: {}, speed: { agents: {} } };
    if (l.status === "fulfilled") voices.list = l.value;
    const failed = [c, l].filter((r) => r.status === "rejected");
    if (failed.length) {
      voices.failedAt = now;
      console.warn("yoke: read-aloud voices", ...failed.map((r) => (r as PromiseRejectedResult).reason));
    }
    render(SOON);
  });
  return voicesLoad;
}

/** What the player reads a reply with, for every agent: the default voice and speed from
 *  Settings. A null voice is the system voice. */
export function readAloudVoice(): { voice: string | null; rate: number } {
  const c = voices.choices;
  if (!c) return { voice: null, rate: 1 };
  return { voice: resolveVoice(c, voices.list ?? [])?.id ?? null, rate: resolveSpeed(c) };
}
