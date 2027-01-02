// Voice notes apart from the DOM: the length cap, how a recording is cut into pieces for the speech
// model, and the words a finished note puts in the box.

/** The longest voice note. One number, so raising it is a one-line change. */
export const VOICE_NOTE_MAX_MS = 30 * 60_000;
/** The speech model's rate: the window decodes the recording to this before sending it. */
export const SPEECH_RATE = 16_000;
/** About how long each piece sent to the speech model is. */
export const PIECE_SECONDS = 20;
/** How far back from a piece's end to look for a quiet place to cut. */
const SEARCH_SECONDS = 3;
/** The stretch whose loudness decides a quiet place. */
const QUIET_SECONDS = 0.5;

/** "m:ss", or "h:mm:ss" from an hour. */
export function clockText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** The note's Library title. */
export const noteTitle = (ms: number) => `Voice note ${clockText(ms)}`;

/** Whether a recording that started at `started` has reached the cap at `now`. */
export const atCap = (started: number, now: number, max = VOICE_NOTE_MAX_MS) => now - started >= max;

/** Where to cut `samples` into pieces of about `PIECE_SECONDS`: each cut falls at the quietest
 *  half-second in the last few seconds of its piece, so a word isn't split between two. */
export function pieces(samples: Float32Array, rate = SPEECH_RATE): [number, number][] {
  const piece = PIECE_SECONDS * rate;
  const search = SEARCH_SECONDS * rate;
  const quiet = Math.max(1, Math.floor(QUIET_SECONDS * rate));
  const out: [number, number][] = [];
  let start = 0;
  while (samples.length - start > piece) {
    const end = start + piece;
    let best = end;
    let bestEnergy = Infinity;
    // Step by a tenth of the window: fine enough to find a pause, cheap over half an hour.
    const step = Math.max(1, Math.floor(quiet / 10));
    for (let at = end - search; at + quiet <= end; at += step) {
      let energy = 0;
      for (let i = at; i < at + quiet; i++) energy += samples[i] * samples[i];
      if (energy < bestEnergy) {
        bestEnergy = energy;
        best = at + Math.floor(quiet / 2);
      }
    }
    out.push([start, best]);
    start = best;
  }
  if (samples.length > start) out.push([start, samples.length]);
  return out;
}

/** `samples` as base64 of little-endian 16-bit PCM, what voice_transcribe reads. */
export function pcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, v < 0 ? Math.round(v * 32768) : Math.round(v * 32767), true);
  }
  let text = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) text += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(text);
}

/** What a kept note puts in the box: its pill, then the transcript, or why there is none. */
export function noteDraft(ref: string, transcript: string | null): string {
  const words = transcript?.trim();
  return words ? `${ref} ${words}` : `${ref} `;
}
