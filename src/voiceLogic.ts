// Read-aloud voice and speed per agent: what the agent menu offers and which voice a reply gets.
// The Rust core only stores the choices in voices.json; which voice a reply gets is decided here.
import type { AiStatus } from "./aiSettings";

/** A Mac voice, as `tts_voices` lists it. */
export type MacVoice = { id: string; name: string; language: string; quality: string; gender: string };

export type VoiceChoices = {
  voices: Record<string, { default?: string | null; agents: Record<string, string> }>;
  speed: { default?: number | null; agents: Record<string, number> };
};

/** Where the Mac's own voices are kept in voices.json; a paid service gets its own key. */
export const SOURCE = "system";

export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];

export function agentKey(project: string, agent: string): string {
  return `${project}/${agent}`;
}

/** Siri's natural voices are listed by macOS but don't speak through AVSpeechSynthesizer. */
export function pickableVoices(list: MacVoice[]): MacVoice[] {
  return list.filter((v) => !v.id.startsWith("com.apple.siri.natural."));
}

let names: Intl.DisplayNames | null | undefined;

/** "en-GB" → "British English", or the code itself when the name isn't known. */
export function accentLabel(language: string): string {
  if (names === undefined) {
    try {
      names = new Intl.DisplayNames(["en"], { type: "language" });
    } catch {
      names = null;
    }
  }
  try {
    return names?.of(language) ?? language;
  } catch {
    return language;
  }
}

/** The voices by accent, accents in alphabetical order, each keeping the list's order. */
export function groupVoices(list: MacVoice[]): { label: string; voices: MacVoice[] }[] {
  const groups = new Map<string, MacVoice[]>();
  for (const v of pickableVoices(list)) {
    const label = accentLabel(v.language);
    groups.set(label, [...(groups.get(label) ?? []), v]);
  }
  return [...groups].map(([label, voices]) => ({ label, voices })).sort((a, b) => a.label.localeCompare(b.label));
}

function source(c: VoiceChoices) {
  return c.voices[SOURCE] ?? { agents: {} };
}

/** The agent's voice, else the default, skipping voices no longer on this Mac; null is the
 *  system voice. */
export function resolveVoice(c: VoiceChoices, key: string, list: MacVoice[]): MacVoice | null {
  const s = source(c);
  for (const id of [s.agents[key], s.default]) {
    const found = id ? list.find((v) => v.id === id) : undefined;
    if (found) return found;
  }
  return null;
}

/** Held to 0.75x–2x, since voices.json can be edited by hand. */
export function resolveSpeed(c: VoiceChoices, key: string): number {
  const s = c.speed.agents[key] ?? c.speed.default ?? 1;
  return Number.isFinite(s) ? Math.min(SPEEDS[SPEEDS.length - 1], Math.max(SPEEDS[0], s)) : 1;
}

export function speedLabel(speed: number): string {
  return `${speed}x`;
}

export function defaultVoiceLabel(c: VoiceChoices, list: MacVoice[]): string {
  const id = source(c).default;
  const v = id ? list.find((x) => x.id === id) : undefined;
  return `Default (${v?.name ?? "Mac voice"})`;
}

/** "Voice: Daniel · 1.25x" for what the agent has of its own; null when it follows the defaults. */
export function rowVoiceLine(c: VoiceChoices, key: string, list: MacVoice[]): string | null {
  const id = source(c).agents[key];
  const voice = id ? list.find((v) => v.id === id)?.name : undefined;
  const speed = c.speed.agents[key];
  const parts = [voice, speed !== undefined ? speedLabel(speed) : undefined].filter(Boolean);
  return parts.length ? `Voice: ${parts.join(" · ")}` : null;
}

/** Read-aloud is part of AI Enabled: offered unless AI Enabled is known to be off. The choices
 *  are kept while it is off. */
export function readAloudOffered(status: AiStatus | null | undefined): boolean {
  return status?.enabled !== false;
}
