import { toUiError } from "../logic";
import { decodeClipLevels, levelAt } from "./clipLevels";
import type { MacSpeaker } from "./macSpeaker";
import type { MeterRefusal, SpeakHandlers, Speaker, SpeechMeter } from "./speaker";

export const NATURAL_PREFERENCE_EVENT = "yoke-natural-voice-preference";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
type Word = { start_ms: number; end_ms: number; text_start: number; text_end: number };
type Clip = { mp3_b64: string; words: Word[] };
type NaturalReply = { status: "audio" | "partial"; clips: Clip[] }
  | { status: "fallback" | "paid_fallback" | "no_credits" | "unavailable" };
type NaturalPlayback = { id: string; request: Parameters<SpeechMeter["authorize"]>[0]; fallback: boolean };
const idForPlayback = () => crypto.getRandomValues(new Uint32Array(4)).join("-");


function playClip(clip: Clip, rate: number, signal: AbortSignal, handlers: SpeakHandlers, attach: (audio: HTMLAudioElement) => () => void): Promise<void> {
  const bytes = Uint8Array.from(atob(clip.mp3_b64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
  const audio = new Audio(url);
  audio.playbackRate = rate;
  const detach = attach(audio);
  let levels: Float32Array | null = null;
  // Measured alongside playback: the waveform starts once decoding finishes, and a clip that
  // can't be decoded still plays.
  let closed = false;
  void decodeClipLevels(bytes).then((measured) => { if (!closed) levels = measured; });
  return new Promise((resolve, reject) => {
    let frame = 0;
    let index = 0;
    let reported = -1;
    let shownWindow = -1;
    function highlight() {
      const level = levels && levelAt(levels, audio.currentTime);
      if (level && level.index !== shownWindow) {
        shownWindow = level.index;
        handlers.level?.(level.value);
      }
      const ms = audio.currentTime * 1000;
      while (index < clip.words.length && clip.words[index].end_ms <= ms) index++;
      const word = clip.words[index];
      if (word && index !== reported && ms >= word.start_ms) {
        reported = index;
        handlers.word(word.text_start, word.text_end - word.text_start);
      }
      if (!closed) frame = requestAnimationFrame(highlight);
    }
    function clean() {
      if (closed) return;
      closed = true;
      levels = null;
      cancelAnimationFrame(frame);
      signal.removeEventListener("abort", finish);
      audio.onended = null;
      audio.onerror = null;
      detach();
      audio.pause();
      audio.removeAttribute("src");
      URL.revokeObjectURL(url);
    }
    function finish() {
      clean();
      resolve();
    }
    function fail() {
      clean();
      reject(new Error("Couldn't play the natural voice."));
    }
    audio.onended = finish;
    audio.onerror = fail;
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) return finish();
    void audio.play().then(() => {
      if (!closed) { handlers.started?.(); highlight(); }
    }, fail);
  });
}

/** The relay meters natural paragraphs. Use the ordinary Mac meter after a definite pre-audio
 * refusal, unless the native command has already authorized fallback for the same paid playback. */
export function readAloudSpeakers(
  mac: MacSpeaker,
  macMeter: SpeechMeter,
  call: Call,
  showFallback: () => void,
): { speaker: Speaker; meter: SpeechMeter } {
  let active: AbortController | null = null;
  let generation = 0;
  let playback: NaturalPlayback | null = null;
  let announced = false;
  let muted = false;
  let activeAudio: HTMLAudioElement | null = null;
  const meter: SpeechMeter = {
    async authorize(req) {
      const current = ++generation;
      await mac.settled();
      const optedIn = await call<boolean>("tts_natural_preference").catch(() => false);
      if (current !== generation) return { ok: false, reason: "unavailable" };
      const request = { ...req, speaker: mac.id };
      playback = optedIn === true ? { id: idForPlayback(), request, fallback: false } : null;
      return playback ? { ok: true } : macMeter.authorize(request);
    },
  };
  const speaker: Speaker = {
    id: mac.id,
    billing: "credits",
    waitsForStart: true,
    speak(utterance, handlers) {
      const current = playback;
      if (!current || current.fallback) {
        handlers.started?.();
        return mac.speak(utterance, handlers);
      }
      muted = !!utterance.muted;
      active?.abort();
      const controller = new AbortController();
      active = controller;
      const { signal } = controller;
      const refused = (refusal: MeterRefusal) => {
        if (handlers.refused) handlers.refused(refusal);
        else handlers.error("Natural voices are unavailable.");
      };
      const run = async () => {
        const result = await call<NaturalReply>("tts_natural", {
          playback: current.id,
          replyKey: utterance.reply,
          text: utterance.naturalText ?? utterance.text,
        });
        if (signal.aborted) return;
        if (result.status === "no_credits") {
          refused({ ok: false, reason: "no_credits" });
          return;
        }
        if (result.status === "fallback" || result.status === "paid_fallback") {
          if (result.status === "fallback") {
            const meterReply = await macMeter.authorize(current.request);
            if (signal.aborted) return;
            if (!meterReply.ok) return refused(meterReply);
          }
          current.fallback = true;
          if (!announced) {
            announced = true;
            showFallback();
          }
          handlers.started?.();
          mac.speak({ ...utterance, muted }, handlers);
          return;
        }
        if (result.status !== "audio" && result.status !== "partial") {
          throw new Error("Natural voices are unavailable.");
        }
        for (const clip of result.clips) {
          if (signal.aborted) return;
          await playClip(clip, utterance.rate, signal, handlers, (audio) => {
            activeAudio = audio;
            audio.muted = muted;
            return () => { if (activeAudio === audio) activeAudio = null; };
          });
        }
        if (signal.aborted) return;
        if (result.status === "partial") handlers.error("The natural voice stopped before the paragraph finished.");
        else handlers.done();
      };
      void run().catch((error) => {
        if (signal.aborted) return;
        const { kind, message } = toUiError(error);
        if (kind === "stopped") return refused({ ok: false, reason: "stopped", notice: message });
        if (kind === "ai_off") return refused({ ok: false, reason: "ai_off" });
        handlers.error("Natural voices are unavailable.");
      });
    },
    setMuted(value) {
      if (!playback || playback.fallback) return false;
      muted = value;
      if (activeAudio) activeAudio.muted = value;
      return true;
    },
    stop() {
      generation++;
      playback = null;
      active?.abort();
      active = null;
      mac.stop();
    },
  };
  return { speaker, meter };
}
