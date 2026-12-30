// The Mac's own voices behind the Speaker interface, and the read-aloud charge behind the
// SpeechMeter interface. The core's speech engine speaks one utterance at a time and tags each
// event with the utterance id it was given.
import type { MeterReply, SpeakHandlers, Speaker, SpeechMeter } from "./speaker";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
type Listen = <T>(event: string, fn: (e: { payload: T }) => void) => Promise<() => void>;

type WordEvent = { id: string; start: number; len: number };
type DoneEvent = { id: string };
type LevelEvent = { id: string; level: number };
type ErrorEvent = { id: string; message: string };

const message = (err: unknown) => (err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));

/** The Mac's speaker also previews a voice: it says a fixed line the core holds, uncharged. */
export type MacSpeaker = Speaker & { preview(voice: string | null, rate: number): Promise<void>; settled(): Promise<unknown> };

export function macSpeaker(call: Call, listen: Listen): MacSpeaker {
  let current: { id: string; on: SpeakHandlers } | null = null;
  // The latest tts_stop, which a preview waits for: the core may run two commands at once, and
  // a stop answered after the preview started would silence it.
  let stopping: Promise<unknown> = Promise.resolve();
  let n = 0;
  let subscribed: Promise<unknown> | null = null;
  const mine = (id: string) => (current?.id === id ? current.on : null);
  const subscribe = () =>
    (subscribed ??= Promise.all([
      listen<WordEvent>("tts_word", (e) => mine(e.payload.id)?.word(e.payload.start, e.payload.len)),
      listen<LevelEvent>("tts_level", ({ payload }) => {
        if (Number.isFinite(payload.level)) mine(payload.id)?.level?.(Math.max(0, Math.min(1, payload.level)));
      }),
      listen<DoneEvent>("tts_done", (e) => {
        const on = mine(e.payload.id);
        if (!on) return;
        current = null;
        on.done();
      }),
      listen<ErrorEvent>("tts_error", (e) => {
        const on = mine(e.payload.id);
        if (!on) return;
        current = null;
        on.error(e.payload.message);
      }),
    ]).catch((err) => {
      subscribed = null;
      throw err;
    }));

  return {
    id: "mac",
    billing: "credits",
    speak(u, on) {
      const id = `say-${Date.now().toString(36)}-${++n}`;
      current = { id, on };
      // Listening starts before the first speak, so its first word can't arrive unheard.
      void subscribe()
        .then(() => {
          // Stopped or replaced while the listeners were being set up: say nothing.
          if (!mine(id)) return;
          return call("tts_speak", { id, text: u.text, voice: u.voice, rate: u.rate, replyKey: u.reply, last: u.last, ...(u.muted ? { muted: true } : {}) });
        })
        .catch((err) => {
          const live = mine(id);
          if (!live) return;
          current = null;
          live.error(message(err));
        });
    },
    stop() {
      current = null;
      stopping = call("tts_stop").catch((err) => console.error("read aloud stop", err));
    },
    settled: () => stopping,
    async preview(voice, rate) {
      current = null;
      await stopping;
      // A reading started while the stop was answered wins: previewing now would cut it off.
      if (current) return;
      try {
        await call("tts_preview", { voice, rate });
      } catch (err) {
        throw new Error(message(err));
      }
    },
  };
}

type Charge = { status: "ok"; balance_units: number } | { status: "ai_off" | "no_credits" | "verify_email" | "unavailable" | "too_long" };

/** Debits the credit ledger for one start of a reply's playback. */
export function chargeMeter(call: Call): SpeechMeter {
  return {
    async authorize(req): Promise<MeterReply> {
      let charge: Charge;
      try {
        charge = await call<Charge>("tts_charge", { replyKey: req.reply, chars: req.chars });
      } catch (err) {
        const e = err as { kind?: unknown; message?: unknown } | null;
        if (e?.kind === "stopped" && typeof e.message === "string") return { ok: false, reason: "stopped", notice: e.message };
        throw err;
      }
      if (charge?.status === "ok") return { ok: true };
      if (charge?.status === "ai_off" || charge?.status === "no_credits" || charge?.status === "verify_email" || charge?.status === "too_long") return { ok: false, reason: charge.status };
      return { ok: false, reason: "unavailable" };
    },
  };
}
