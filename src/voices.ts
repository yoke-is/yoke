// Read-aloud choices per agent (voices.json) and the Mac's voices, loaded once for the agent menus.
import { call, render, showNotice } from "./app";
import type { AiStatus } from "./aiSettings";
import { agentKey, pickableVoices, resolveSpeed, resolveVoice, SOURCE, type MacVoice, type VoiceChoices } from "./voiceLogic";

const AI_MS = 30_000;

export const voices = {
  choices: null as VoiceChoices | null,
  /** The Mac's voices; empty when this build has no speech engine. */
  list: null as MacVoice[] | null,
  ai: null as AiStatus | null,
  aiAt: 0,
  loading: false,
};

/** Speaks a fixed line in a voice, for ▶ and Test voice; set by the read-aloud player. */
type Preview = (voice: string | null, rate: number) => void;
let preview: Preview | null = null;

export function setVoicePreview(fn: Preview | null) {
  preview = fn;
  render();
}

export function voicePreview(): Preview | null {
  return preview;
}

/** Load the choices and voices once, and AI Enabled every half minute while menus draw. */
export function ensureVoices(now = Date.now()) {
  if (now - voices.aiAt >= AI_MS) {
    voices.aiAt = now;
    call<AiStatus>("ai_status").then(
      (s) => {
        voices.ai = s;
        render();
      },
      () => {},
    );
  }
  if (voices.loading || (voices.choices && voices.list)) return;
  voices.loading = true;
  Promise.all([
    call<VoiceChoices>("voices_get"),
    call<MacVoice[]>("tts_voices").then(
      (l) => pickableVoices(l ?? []),
      () => [] as MacVoice[],
    ),
  ]).then(
    ([choices, list]) => {
      voices.choices = choices ?? { voices: {}, speed: { agents: {} } };
      voices.list = list;
      voices.loading = false;
      render();
    },
    (e) => {
      voices.loading = false;
      console.warn("yoke: read-aloud voices", e);
    },
  );
}

async function change(c: Record<string, unknown>, shown: string) {
  try {
    voices.choices = await call<VoiceChoices>("voices_set", { change: c });
  } catch (e) {
    showNotice(`Couldn't save ${shown}'s voice: ${(e as { message?: string }).message ?? e}`);
  }
  render();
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
