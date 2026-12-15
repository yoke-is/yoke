// Read-aloud choices per agent (voices.json) and the Mac's voices, loaded once for the agent menus.
import { call, render, showNotice } from "./app";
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

export function setVoicePreview(fn: Preview | null) {
  preview = fn;
  render();
}

export function voicePreview(): Preview | null {
  return preview;
}

/** Rejects when the voices can't be read, so a failed read is retried rather than kept as none. */
function macVoices(): Promise<MacVoice[]> {
  return call<MacVoice[]>("tts_voices").then((l) => pickableVoices(l ?? []));
}

/** Load the choices and voices once (again a minute after a failure), and AI Enabled every
 *  half minute while menus draw. */
export function ensureVoices(now = Date.now()) {
  if (now - voices.aiAt >= AI_MS) {
    voices.aiAt = now;
    call<AiStatus>("ai_status").then(
      (s) => {
        const changed = voices.ai?.enabled !== s?.enabled;
        voices.ai = s;
        if (changed) render();
      },
      () => {},
    );
  }
  if (voices.loading || (voices.choices && voices.list) || now - voices.failedAt < RETRY_MS) return;
  voices.loading = true;
  Promise.all([call<VoiceChoices>("voices_get"), macVoices()]).then(
    ([choices, list]) => {
      voices.choices = choices ?? { voices: {}, speed: { agents: {} } };
      voices.list = list;
      voices.loading = false;
      render();
    },
    (e) => {
      voices.loading = false;
      voices.failedAt = now;
      console.warn("yoke: read-aloud voices", e);
    },
  );
}

let reads = 0;

/** Read the Mac's voices again, so a voice added or removed since shows as it is. A failed or
 *  overtaken read keeps the list as it was. */
export async function refreshVoices() {
  const n = ++reads;
  const list = await macVoices().catch(() => null);
  if (n !== reads || !list) return;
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
      showNotice(`Couldn't save ${shown}'s voice: ${(e as { message?: string }).message ?? e}`);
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
