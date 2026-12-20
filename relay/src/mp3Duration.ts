/** MP3 Layer III frame durations, using gapless delay/padding when present. No bitrate/character estimate is
 * used for the final word. ID3 metadata is skipped; malformed or truncated audio is refused. */
export function mp3DurationMs(bytes: Uint8Array): number {
  const bad = () => { throw new Error("invalid_mp3"); };
  let at = 0, seconds = 0, frames = 0, first = true, trimSeconds = 0;
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    if (bytes.length < 10 || bytes[3] < 2 || bytes[3] > 4 || (bytes[5] & 0x10) || bytes.slice(6, 10).some(v => v > 127)) bad();
    at = 10 + bytes[6] * 2 ** 21 + bytes[7] * 2 ** 14 + bytes[8] * 128 + bytes[9];
  }
  while (at < bytes.length) {
    if (bytes[at] === 0 && bytes.subarray(at).every(v => v === 0)) { at = bytes.length; break; }
    if (bytes.length - at >= 128 && bytes[at] === 0x54 && bytes[at + 1] === 0x41 && bytes[at + 2] === 0x47) { at += 128; continue; }
    if (at + 4 > bytes.length || bytes[at] !== 255 || (bytes[at + 1] & 0xe0) !== 0xe0) bad();
    const version = (bytes[at + 1] >> 3) & 3, layer = (bytes[at + 1] >> 1) & 3;
    const index = bytes[at + 2] >> 4, rateIndex = (bytes[at + 2] >> 2) & 3;
    if (version === 1 || layer !== 1 || index === 0 || index === 15 || rateIndex === 3) bad();
    const rate = [44100, 48000, 32000][rateIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const kbps = (version === 3 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[index];
    const length = Math.floor((version === 3 ? 144 : 72) * kbps * 1000 / rate) + ((bytes[at + 2] >> 1) & 1);
    if (at + length > bytes.length) bad();
    const mono = (bytes[at + 3] >> 6) === 3;
    const side = version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
    const xing = at + 4 + ((bytes[at + 1] & 1) ? 0 : 2) + side;
    const hasXing = first && xing + 8 <= at + length && ["Xing", "Info"].includes(tag(xing));
    const metadata = hasXing || (first && at + 40 <= at + length && tag(at + 36) === "VBRI");
    if (hasXing) {
      const flags = bytes[xing + 7];
      const encoder = xing + 8 + ((flags & 1) ? 4 : 0) + ((flags & 2) ? 4 : 0)
        + ((flags & 4) ? 100 : 0) + ((flags & 8) ? 4 : 0);
      // LAME-compatible encoders store delay and end padding as two 12-bit sample counts.
      if (encoder + 24 <= at + length && ["LAME", "Lavc", "Lavf"].includes(tag(encoder))) {
        const packed = bytes[encoder + 21] * 65536 + bytes[encoder + 22] * 256 + bytes[encoder + 23];
        trimSeconds = ((packed >> 12) + (packed & 4095)) / rate;
      }
    }
    if (!metadata) { seconds += (version === 3 ? 1152 : 576) / rate; frames++; }
    first = false; at += length;
  }
  if (!frames || at !== bytes.length || trimSeconds >= seconds) bad();
  return Math.round((seconds - trimSeconds) * 1000);
}
