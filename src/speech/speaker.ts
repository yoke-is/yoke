// What the read-aloud player needs from a voice and from billing, so a paid voice service can
// plug in later beside the Mac's own voices without the player changing.
import type { AiStatus } from "../aiSettings";

/** One paragraph to speak. `voice` null means the speaker's default; `rate` is a multiplier
 *  (1 = normal). `reply` names the reply it belongs to, which the meter charged; `last` marks
 *  its final paragraph, whose end ends the playback. */
export type Utterance = { text: string; naturalText?: string; voice: string | null; rate: number; reply: string; last: boolean; muted?: boolean };

/** Word offsets are UTF-16 units into the utterance's text, as `prepareSpeech` counts them. */
export type SpeakHandlers = {
  /** Authorization and any asynchronous setup have completed. */
  started?(): void;
  word(start: number, len: number): void;
  /** Measured PCM RMS in [0, 1], before playback mute gain. */
  level?(value: number): void;
  done(): void;
  error(message: string): void;
  refused?(refusal: MeterRefusal): void;
};

export interface Speaker {
  id: string;
  /** How its speech is paid for; the player charges through its meter either way. */
  billing: "free" | "credits";
  /** Reports started after asynchronous synthesis or fallback authorization. */
  waitsForStart?: boolean;
  /** Start speaking `u`, replacing anything this speaker is saying. */
  speak(u: Utterance, on: SpeakHandlers): void;
  /** Stop at once; the stopped utterance reports nothing more. */
  stop(): void;
  /** Return true when the current playback was muted in place. */
  setMuted?(muted: boolean): boolean;
}

/** `stopped`: everything is stopped, so the charge was refused with what Resume would allow. */
export type MeterReason = "ai_off" | "no_credits" | "verify_email" | "unavailable" | "too_long";
export type MeterRefusal = { ok: false; reason: MeterReason } | { ok: false; reason: "stopped"; notice: string };
export type MeterReply = { ok: true } | MeterRefusal;

/** Asked once per reply, before its first paragraph, with the reply's spoken length. */
export interface SpeechMeter {
  authorize(req: { speaker: string; operation: string; chars: number; reply: string }): Promise<MeterReply>;
}

/** Read-aloud is part of AI Enabled: Listen is offered unless AI Enabled is known to be off. An
 *  unknown status or inactive credits still offer it, because nothing is spoken until the
 *  charge succeeds, and a refused charge says why. */
export function readAloudOffered(status: AiStatus | null | undefined): boolean {
  return status?.enabled !== false;
}
