/** Google is a provider adapter, not an HTTP authorization or billing boundary. */
import { mp3DurationMs } from "./mp3Duration";

export interface GoogleTtsEnv { GOOGLE_TTS_API_KEY?: string }
export type SpeechWord = { start_ms: number; end_ms: number; text_start: number; text_end: number };
export type SpeechEvent =
  | { type: "audio"; mp3_b64: string }
  | { type: "words"; words: SpeechWord[] }
  | { type: "done"; chars_billed: number };
export class SpeechFailure extends Error {
  constructor(readonly code: "invalid_text" | "invalid_voice" | "speech_unavailable" | "speech_provider_failed" | "speech_alignment_failed") { super(code); }
}

const selections = [
  ["us", "en-US", "American", "C", "female"], ["us", "en-US", "American", "D", "male"],
  ["us", "en-US", "American", "F", "female"], ["us", "en-US", "American", "I", "male"],
  ["us", "en-US", "American", "H", "female"], ["us", "en-US", "American", "J", "male"],
  ["gb", "en-GB", "British", "A", "female"], ["gb", "en-GB", "British", "B", "male"],
  ["gb", "en-GB", "British", "F", "female"], ["gb", "en-GB", "British", "D", "male"],
  ["gb", "en-GB", "British", "N", "female"], ["gb", "en-GB", "British", "O", "male"],
  ["au", "en-AU", "Australian", "A", "female"], ["au", "en-AU", "Australian", "B", "male"],
  ["au", "en-AU", "Australian", "C", "female"], ["au", "en-AU", "Australian", "D", "male"],
  ["in", "en-IN", "Indian", "A", "female"], ["in", "en-IN", "Indian", "B", "male"],
  ["in", "en-IN", "Indian", "D", "female"], ["in", "en-IN", "Indian", "C", "male"],
] as const;
export const GOOGLE_VOICES = selections.map(([id, locale, accent, letter, gender]) => ({
  id: `natural-${id}-${letter.toLowerCase()}`, provider: "google" as const,
  provider_voice_id: `${locale}-Neural2-${letter}`, locale, name: `${accent} ${letter}`,
  gender, accent, tier: "Neural2", timing: "word" as const,
}));

export const MAX_GOOGLE_SSML_BYTES = 5000;
export const MAX_GOOGLE_TEXT_CHARS = 1000;
const encode = new TextEncoder();
const escapeXml = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
export type MarkedWord = { mark: string; start: number; end: number };
export type SpeechChunk = { ssml: string; words: MarkedWord[]; chars_billed: number };

/** Offsets stay in the original prepared text's UTF-16 units. Whitespace is preserved.
 * Long tokens are split at code-point boundaries; markup overhead counts towards the byte cap. */
export function googleChunks(text: string): SpeechChunk[] {
  if (!text.trim() || [...text].length > MAX_GOOGLE_TEXT_CHARS || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(text)
    || /[\uD800-\uDFFF]/u.test(text)) throw new SpeechFailure("invalid_text");
  const chunks: SpeechChunk[] = [];
  let inner = "", words: MarkedWord[] = [], mark = 0;
  const flush = () => {
    if (!inner) return;
    const ssml = `<speak>${inner}</speak>`;
    // Google bills SSML input characters except mark tags, including the speak wrapper/entities.
    const billable = ssml.replace(/<mark name="w\d+"\/>/g, "");
    if (words.length) chunks.push({ ssml, words, chars_billed: [...billable].length });
    inner = ""; words = [];
  };
  for (const token of text.matchAll(/\s+|\S+/gu)) {
    if (/^\s/u.test(token[0])) {
      for (const c of token[0]) {
        if (encode.encode(`<speak>${inner}${c}</speak>`).length > MAX_GOOGLE_SSML_BYTES) flush();
        inner += c;
      }
      if (/\n[ \t\r]*\n/u.test(token[0])) flush();
      continue;
    }
    if (words.length && encode.encode(`<speak>${inner}<mark name="w${mark}"/>${escapeXml(token[0])}</speak>`).length > MAX_GOOGLE_SSML_BYTES) flush();
    let offset = token.index;
    let value = "", start = offset;
    const add = () => {
      if (!value) return;
      const name = `w${mark++}`;
      inner += `<mark name="${name}"/>${value}`;
      words.push({ mark: name, start, end: offset });
      value = ""; start = offset;
    };
    for (const c of token[0]) {
      const next = escapeXml(c);
      if (encode.encode(`<speak>${inner}<mark name="w${mark}"/>${value}${next}</speak>`).length > MAX_GOOGLE_SSML_BYTES) {
        add(); flush(); start = offset;
      }
      value += next; offset += c.length;
    }
    add();
  }
  flush();
  return chunks;
}

const ENDPOINT = "https://texttospeech.googleapis.com/v1beta1/text:synthesize";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
async function limitedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new SpeechFailure("speech_provider_failed");
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) throw new SpeechFailure("speech_provider_failed");
      parts.push(value);
    }
  } finally { signal.removeEventListener("abort", cancel); void reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size);
  let at = 0; for (const part of parts) { bytes.set(part, at); at += part.length; }
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** A missing/extra/non-monotonic mark is a provider failure, never invented timing. */
export function mapGoogleWords(chunk: SpeechChunk, points: unknown, duration: number): SpeechWord[] {
  if (!Array.isArray(points) || points.length !== chunk.words.length) throw new SpeechFailure("speech_alignment_failed");
  const byName = new Map<string, number>();
  for (const p of points) {
    if (!p || typeof p.markName !== "string" || typeof p.timeSeconds !== "number" || !Number.isFinite(p.timeSeconds)
      || p.timeSeconds < 0 || byName.has(p.markName)) throw new SpeechFailure("speech_alignment_failed");
    byName.set(p.markName, Math.round(p.timeSeconds * 1000));
  }
  const starts = chunk.words.map(w => byName.get(w.mark));
  if (!Number.isFinite(duration) || duration <= 0 || starts.some((s, i) => s === undefined || s >= duration || (i > 0 && s <= starts[i - 1]!)))
    throw new SpeechFailure("speech_alignment_failed");
  return chunk.words.map((w, i) => ({ start_ms: starts[i]!, end_ms: starts[i + 1] ?? duration, text_start: w.start, text_end: w.end }));
}

/** Emits an audio/words pair per SSML-sized clip, then a single completion. Times are clip-local;
 * text offsets address the full input. Callers must authorize/debit before consuming this generator.
 * Alignment is deliberately strict: never invent highlights for missing or zero-length words.
 * A metered caller must refund a clip that fails before its audio event; earlier emitted clips
 * may have incurred provider usage. Abort/failure ends without done. Never logs text, keys or audio. */
export async function* googleSpeech(text: string, voiceId: string, env: GoogleTtsEnv, signal?: AbortSignal): AsyncGenerator<SpeechEvent> {
  if (!GOOGLE_VOICES.some(v => v.id === voiceId)) throw new SpeechFailure("invalid_voice");
  yield* googleSpeechChunks(googleChunks(text), voiceId, env, signal);
}

/** The relay prices these same prepared clips before handing them to the provider. */
export async function* googleSpeechChunks(chunks: SpeechChunk[], voiceId: string, env: GoogleTtsEnv, signal?: AbortSignal): AsyncGenerator<SpeechEvent> {
  const voice = GOOGLE_VOICES.find(v => v.id === voiceId);
  if (!voice) throw new SpeechFailure("invalid_voice");
  const key = env.GOOGLE_TTS_API_KEY?.trim();
  if (!key) throw new SpeechFailure("speech_unavailable");
  let chars = 0;
  for (const chunk of chunks) {
    try {
      signal?.throwIfAborted();
      const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
      const response = await fetch(ENDPOINT, {
        // Reject redirect responses below so the key never leaves the configured origin.
        method: "POST", redirect: "manual",
        signal: deadline,
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ input: { ssml: chunk.ssml }, voice: { languageCode: voice.locale, name: voice.provider_voice_id },
          audioConfig: { audioEncoding: "MP3" }, enableTimePointing: ["SSML_MARK"] }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new SpeechFailure("speech_provider_failed");
      }
      const data = await limitedJson(response, deadline) as { audioContent?: unknown; timepoints?: unknown };
      if (typeof data?.audioContent !== "string" || !data.audioContent)
        throw new SpeechFailure("speech_provider_failed");
      const audio = Uint8Array.from(atob(data.audioContent), c => c.charCodeAt(0));
      const words = mapGoogleWords(chunk, data.timepoints, mp3DurationMs(audio));
      signal?.throwIfAborted();
      yield { type: "audio", mp3_b64: data.audioContent };
      signal?.throwIfAborted();
      yield { type: "words", words };
      chars += chunk.chars_billed;
    } catch (error) {
      if (error instanceof SpeechFailure) throw error;
      throw new SpeechFailure("speech_provider_failed");
    }
  }
  if (signal?.aborted) throw new SpeechFailure("speech_provider_failed");
  yield { type: "done", chars_billed: chars };
}
