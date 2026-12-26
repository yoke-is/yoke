// A joined project's thread reaches the window with each picture as a reference (../chatImages),
// as chat.rs's `refer_images` sends it on a Mac: the window asks for a picture when it shows it.
import { embeddedPicture } from '../attachLogic';
import { closesCodeFence, codeFenceMarker } from '../markdown';

type Said = { text?: unknown; context?: unknown };

/** An event's texts, in the order their pictures are counted. */
const FIELDS = ['text', 'context'] as const;

/** `text` with `swap` called on each line the chat draws as a picture, in order. */
function eachPicture(text: string, swap: (alt: string, data: string) => string): string {
  if (!text.includes('](data:image/')) return text;
  let fence: string | undefined;
  return text.split('\n').map(line => {
    if (fence) { if (closesCodeFence(line, fence)) fence = undefined; return line; }
    fence = codeFenceMarker(line);
    const picture = fence ? null : embeddedPicture(line);
    return picture ? swap(picture.alt, picture.src) + (line.endsWith('\r') ? '\r' : '') : line;
  }).join('\n');
}

/** `event`, said in `room` under number `at`, with a reference in place of each picture. */
export function referPictures<T extends Said>(event: T, room: string, at: number): T {
  const out = { ...event };
  let n = 0;
  for (const field of FIELDS) {
    const text = event[field];
    if (typeof text === 'string') out[field] = eachPicture(text, (alt, data) => {
      const size = pictureSize(data);
      return `![${alt}](yoke-image:${room}.${at}.${n++}.${data.length}${size ? `.${size.width}.${size.height}` : ''})`;
    }) as T[typeof field];
  }
  return out;
}

/** The data URL of picture `n` of `event`, counted as `referPictures` does. */
export function nthPicture(event: Said, n: number): string | undefined {
  const found: string[] = [];
  for (const field of FIELDS) {
    const text = event[field];
    if (typeof text === 'string') eachPicture(text, (_alt, data) => { found.push(data); return ''; });
  }
  return found[n];
}

/** A picture's size from its header, as chat.rs's `image_size` reads it; undefined when it can't be read. */
export function pictureSize(data: string): { width: number; height: number } | undefined {
  const body = data.indexOf(',') + 1;
  /** `length` bytes from byte `start`, decoding only the characters that hold them. */
  const bytes = (start: number, length: number): number[] | undefined => {
    const group = Math.floor(start / 3);
    const chars = data.slice(body + group * 4, body + Math.ceil((start + length) / 3) * 4);
    let raw: string;
    try { raw = atob(chars); } catch { return undefined; }
    const got = [...raw.slice(start - group * 3, start - group * 3 + length)].map(c => c.charCodeAt(0));
    return got.length === length ? got : undefined;
  };
  const is = (b: number[], at: number, word: string) => [...word].every((c, i) => b[at + i] === c.charCodeAt(0));
  const be16 = (b: number[], i: number) => b[i] * 256 + b[i + 1];
  const le16 = (b: number[], i: number) => b[i + 1] * 256 + b[i];
  const sized = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined);
  if (data.startsWith('data:image/png;')) {
    const b = bytes(0, 24);
    return b && is(b, 0, '\x89PNG') ? sized(be16(b, 16) * 65536 + be16(b, 18), be16(b, 20) * 65536 + be16(b, 22)) : undefined;
  }
  if (data.startsWith('data:image/gif;')) {
    const b = bytes(0, 10);
    return b && is(b, 0, 'GIF8') ? sized(le16(b, 6), le16(b, 8)) : undefined;
  }
  if (data.startsWith('data:image/webp;')) {
    const b = bytes(0, 30);
    if (!b || !is(b, 0, 'RIFF') || !is(b, 8, 'WEBP')) return undefined;
    if (is(b, 12, 'VP8 ')) return sized(le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff);
    if (is(b, 12, 'VP8L')) return sized(1 + (le16(b, 21) & 0x3fff), 1 + ((le16(b, 22) >> 6) | ((b[24] & 0x0f) << 10)));
    if (is(b, 12, 'VP8X')) return sized(1 + le16(b, 24) + b[26] * 65536, 1 + le16(b, 27) + b[29] * 65536);
    return undefined;
  }
  if (!data.startsWith('data:image/jpeg;') || String(bytes(0, 2)) !== '255,216') return undefined;
  // Walk the segments to the frame header; each names its own length.
  for (let at = 2; ;) {
    const b = bytes(at, 9);
    if (!b || b[0] !== 0xff || b[1] === 0xd9 || b[1] === 0xda) return undefined;
    if (b[1] === 0xff) at++;
    else if (b[1] >= 0xc0 && b[1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(b[1])) return sized(be16(b, 7), be16(b, 5));
    else at += 2 + be16(b, 2);
  }
}
