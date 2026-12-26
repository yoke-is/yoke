import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { imageRef } from '../chatImages';
import { nthPicture, pictureSize, referPictures } from './roomImages';

const GIF = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
const url = (kind: string, bytes: number[]) => `data:image/${kind};base64,${btoa(String.fromCharCode(...bytes))}`;
const word = (s: string) => [...s].map(c => c.charCodeAt(0));

// chat.rs and markdown.ts read the same cases, so all three agree on which lines are pictures.
const cases = JSON.parse(readFileSync(new URL('../../test-fixtures/chat-fences.json', import.meta.url), 'utf8')) as { name: string; text: string; drawn: string[] }[];
describe('the pictures the chat draws, and no others, become references', () => {
  it.each(cases)('$name', ({ text, drawn }) => {
    const out = referPictures({ text }, 'room1', 7).text;
    expect([...out.matchAll(/!\[([^\]]*)\]\(yoke-image:room1\.7\./g)].map(m => m[1])).toEqual(drawn);
    drawn.forEach((_, n) => expect(nthPicture({ text }, n)).toMatch(/^data:image\//));
    expect(nthPicture({ text }, drawn.length)).toBeUndefined();
  });
});

it('counts the pictures of the text and then of its context, and keeps every other word', () => {
  const PNG = url('png', [...word('\x89PNG\r\n\x1a\n'), 0, 0, 0, 13, ...word('IHDR'), 0, 0, 3, 132, 0, 0, 0, 2]);
  const event = { type: 'sent', text: `One\n![a](${GIF})\nsee ![inline](${GIF})`, context: `![b](${PNG})` };
  expect(referPictures(event, 'r', 3)).toEqual({ type: 'sent', text: `One\n![a](yoke-image:r.3.0.${GIF.length}.1.1)\nsee ![inline](${GIF})`, context: `![b](yoke-image:r.3.1.${PNG.length}.900.2)` });
  expect([nthPicture(event, 0), nthPicture(event, 1), nthPicture(event, 2)]).toEqual([GIF, PNG, undefined]);
  expect(imageRef(`yoke-image:r.3.1.${PNG.length}.900.2`)).toEqual({ thread: 'r', length: PNG.length, size: { width: 900, height: 2 } });
});

it("reads a picture's size from its header", () => {
  const riff = (kind: string, rest: number[]) => url('webp', [...word('RIFF'), 0, 0, 0, 0, ...word('WEBP'), ...word(kind), 0, 0, 0, 0, ...rest, 0, 0, 0, 0, 0, 0]);
  expect(pictureSize(GIF)).toEqual({ width: 1, height: 1 });
  // An EXIF block of 300 bytes comes before the frame header.
  const exif = [0xff, 0xe1, 1, 44, ...Array(298).fill(0)];
  expect(pictureSize(url('jpeg', [0xff, 0xd8, ...exif, 0xff, 0xc0, 0, 17, 8, 3, 132, 6, 64, 3]))).toEqual({ width: 1600, height: 900 });
  expect(pictureSize(riff('VP8 ', [0, 0, 0, 0x9d, 1, 0x2a, 64, 6, 132, 3]))).toEqual({ width: 1600, height: 900 });
  // 14 bits each of width - 1 and height - 1, from the lowest bit up.
  const bits = 1599 | (899 << 14);
  expect(pictureSize(riff('VP8L', [0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, bits >>> 24]))).toEqual({ width: 1600, height: 900 });
  expect(pictureSize(riff('VP8X', [0, 0, 0, 0, 63, 6, 0, 131, 3, 0]))).toEqual({ width: 1600, height: 900 });
  for (const broken of ['data:image/png;base64,aGVsbG8=', 'data:image/jpeg;base64,/9j/2Q==', 'data:image/webp;base64,aGVsbG8=', 'data:image/gif;base64,aGVsbG8=']) expect(pictureSize(broken)).toBeUndefined();
});
