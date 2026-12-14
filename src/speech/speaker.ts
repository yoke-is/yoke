// What the read-aloud player needs from a voice and from billing, so a paid voice service can
// plug in later beside the Mac's own voices without the player changing.
import type { AiStatus } from "../aiSettings";

/** One paragraph to speak. `voice` null means the speaker's default; `rate` is a multiplier
 *  (1 = normal). `reply` names the reply it belongs to, which the meter charged. */
export type Utterance = { text: string; voice: string | null; rate: number; reply: string };

/** Word offsets are UTF-16 units into the utterance's text, as `prepareSpeech` counts them. */
export type SpeakHandlers = { word(start: number, len: number): void; done(): void; error(message: string): void };

export interface Speaker {
  id: string;
  /** How its speech is paid for; the player charges through its meter either way. */
  billing: "free" | "credits";
  /** Start speaking `u`, replacing anything this speaker is saying. */
  speak(u: Utterance, on: SpeakHandlers): void;
  /** Stop at once; the stopped utterance reports nothing more. */
  stop(): void;
}

export type MeterReason = "ai_off" | "no_credits" | "unavailable";
export type MeterReply = { ok: true } | { ok: false; reason: MeterReason };

/** Asked once per reply, before its first paragraph, with the reply's spoken length. */
export interface SpeechMeter {
  authorize(req: { speaker: string; operation: string; chars: number; reply: string }): Promise<MeterReply>;
}

/** Read-aloud is part of AI Enabled: offered only while it is on and credits are active. An
 *  unknown status counts as off. */
export function readAloudAvailable(status: AiStatus | null | undefined): boolean {
  return !!status && status.enabled && status.active;
}
