// Loudness of a natural-voice clip, measured on this Mac from the MP3 already delivered for
// playback, so the Responding waveform moves as it does for Mac voices, muted or not.

/** The Mac voice reports one RMS reading per 20 ms of output (`speech/output.rs`). */
export const LEVEL_WINDOW_S = 0.02;
/** A relay clip carries at most 1,000 characters (`MAX_GOOGLE_TEXT_CHARS` in `relay/src/googleTts.ts`),
 *  about a minute of speech and well under this;
 *  anything larger skips measurement rather than hold a long decoded copy in memory. */
const MAX_CLIP_BYTES = 2 * 1024 * 1024;
/** WebKit's lowest accepted OfflineAudioContext rate; plenty for a speech envelope. */
const DECODE_RATE = 22050;

type Decoded = { sampleRate: number; numberOfChannels: number; getChannelData(channel: number): Float32Array };

/** RMS of the channels' mono mix over consecutive windows, as the Mac voice measures its mono
 *  output; a short final window still counts. */
export function rmsWindows(channels: Float32Array[], sampleRate: number, windowS = LEVEL_WINDOW_S): Float32Array {
  const length = channels[0]?.length ?? 0;
  const size = Math.max(1, Math.round(sampleRate * windowS));
  const levels = new Float32Array(Math.ceil(length / size));
  for (let w = 0; w < levels.length; w++) {
    const end = Math.min(length, (w + 1) * size);
    let square = 0;
    for (let i = w * size; i < end; i++) {
      let sum = 0;
      for (const channel of channels) sum += channel[i];
      const mono = sum / channels.length;
      square += mono * mono;
    }
    levels[w] = Math.min(1, Math.sqrt(square / (end - w * size)));
  }
  return levels;
}

/** The window playing at `seconds` into the clip, or null before it starts or past its end. */
export function levelAt(levels: Float32Array, seconds: number): { index: number; value: number } | null {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const index = Math.floor(seconds / LEVEL_WINDOW_S);
  return index < levels.length ? { index, value: levels[index] } : null;
}

/** Decodes the clip in the page and measures it; null when this browser can't, so playback
 *  goes on without a waveform. */
export async function decodeClipLevels(bytes: Uint8Array): Promise<Float32Array | null> {
  if (bytes.byteLength > MAX_CLIP_BYTES || typeof OfflineAudioContext !== "function") return null;
  try {
    const context = new OfflineAudioContext(1, 1, DECODE_RATE);
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const audio: Decoded = await context.decodeAudioData(copy);
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    return rmsWindows(channels, audio.sampleRate);
  } catch {
    return null;
  }
}
