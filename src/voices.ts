// Read-aloud choices per agent (voices.json) and the Mac's voices, loaded once for the agent menus.
import { call, render, showNotice } from "./app";
import { SOON } from "./renderSoon";
import type { AiStatus } from "./aiSettings";
import { agentKey, pickableVoices, resolveSpeed, resolveVoice, SOURCE, type MacVoice, type VoiceChoices } from "./voiceLogic";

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

// Numbers each read of the Mac's voices, so an older read never overwrites a newer one.
let reads = 0;

// The latest load of the choices and voices; it settles whether it succeeds or fails.
let voicesLoad: Promise<void> = Promise.resolve();

/** Load the choices and voices once (again a minute after a failure), and AI Enabled every
 *  half minute while menus draw. Settles when the load under way, if any, has. */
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
  const n = voices.list ? reads : ++reads;
  const list = voices.list ? Promise.resolve(voices.list) : macVoices();
  voicesLoad = Promise.allSettled([choices, list]).then(([c, l]) => {
    voices.loading = false;
    if (c.status === "fulfilled") voices.choices = c.value ?? { voices: {}, speed: { agents: {} } };
    // An overtaken read still fills an empty list; it never replaces a newer one.
    if (l.status === "fulfilled" && (n === reads || !voices.list)) voices.list = l.value;
    const failed = [c, l].filter((r) => r.status === "rejected");
    if (failed.length) {
      voices.failedAt = now;
      console.warn("yoke: read-aloud voices", ...failed.map((r) => (r as PromiseRejectedResult).reason));
    }
    render(SOON);
  });
  return voicesLoad;
}

/** Read the Mac's voices again, so a voice added or removed since shows as it is. A failed read
 *  keeps the list as it was; an overtaken one only fills an empty list. */
export async function refreshVoices() {
  const n = ++reads;
  const list = await macVoices().catch(() => null);
  if (!list || (n !== reads && voices.list)) return;
  voices.list = list;
  render();
}

// Saves run one after another, so the last change made is the one kept.
let saving: Promise<unknown> = Promise.resolve();

function change(c: Record<string, unknown>, shown: string): Promise<void> {
  const next = saving.then(async () => {
    try {
      voices.choices = await call<VoiceChoices>("voices_set", { change: c });
    } catch (e) {
      console.warn("yoke: saving read-aloud choice", e);
      showNotice(`Couldn't save ${shown}'s voice or speed. Try again.`);
    }
    render();
  });
  // A throw while saving fails that change only; the next one still runs.
  saving = next.catch(() => {});
  return next;
}

/** `voice` null: follow the default voice. */
export function setAgentVoice(project: string, agent: string, voice: string | null, shown: string) {
  return change({ kind: "voice", source: SOURCE, agent: agentKey(project, agent), voice }, shown);
}

/** `speed` null: follow the default speed. */
export function setAgentSpeed(project: string, agent: string, speed: number | null, shown: string) {
  return change({ kind: "speed", agent: agentKey(project, agent), speed }, shown);
}

/** What the player reads the agent's next paragraph with: null voice is the system voice. */
export function agentVoice(project: string, agent: string): { voice: string | null; rate: number } {
  const c = voices.choices;
  if (!c) return { voice: null, rate: 1 };
  const key = agentKey(project, agent);
  return { voice: resolveVoice(c, key, voices.list ?? [])?.id ?? null, rate: resolveSpeed(c, key) };
}
