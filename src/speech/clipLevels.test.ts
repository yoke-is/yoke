// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { decodeClipLevels, levelAt, LEVEL_WINDOW_S, rmsWindows } from "./clipLevels";

afterEach(() => { vi.unstubAllGlobals(); });

it("measures RMS over the Mac voice's 20 ms windows, mixing channels to mono", () => {
  const rate = 1000;
  const left = new Float32Array(60);
  const right = new Float32Array(60);
  left.fill(0.5, 0, 20);
  right.fill(0.5, 0, 20);
  left.fill(1, 20, 40);
  right.fill(-1, 20, 40);
  left.fill(0.3, 40, 60);
  const levels = rmsWindows([left, right], rate);
  expect(Array.from(levels).map((v) => Math.round(v * 1000) / 1000)).toEqual([0.5, 0, 0.15]);
});

it("reads the window under the playback position and nothing past the end", () => {
  const levels = Float32Array.from([0.1, 0.2, 0.3]);
  expect(levelAt(levels, 0)).toEqual({ index: 0, value: expect.closeTo(0.1) });
  expect(levelAt(levels, LEVEL_WINDOW_S * 2.5)).toEqual({ index: 2, value: expect.closeTo(0.3) });
  expect(levelAt(levels, LEVEL_WINDOW_S * 3)).toBeNull();
  expect(levelAt(levels, Number.NaN)).toBeNull();
});

it("decodes a clip locally and measures it", async () => {
  const decode = vi.fn(async (_bytes: ArrayBuffer) => ({ sampleRate: 1000, numberOfChannels: 1, getChannelData: () => new Float32Array(40).fill(0.25) }));
  vi.stubGlobal("OfflineAudioContext", class { decodeAudioData = decode; });
  const levels = await decodeClipLevels(new Uint8Array([1, 2, 3]));
  expect(decode).toHaveBeenCalledOnce();
  expect(Array.from(levels!)).toEqual([0.25, 0.25]);
});

it("gives no levels, without throwing, when the clip can't be decoded or is too large", async () => {
  vi.stubGlobal("OfflineAudioContext", class { decodeAudioData = async () => { throw new Error("EncodingError"); }; });
  await expect(decodeClipLevels(new Uint8Array([1]))).resolves.toBeNull();
  vi.stubGlobal("OfflineAudioContext", undefined);
  await expect(decodeClipLevels(new Uint8Array([1]))).resolves.toBeNull();
  const decode = vi.fn();
  vi.stubGlobal("OfflineAudioContext", class { decodeAudioData = decode; });
  await expect(decodeClipLevels(new Uint8Array(9 * 1024 * 1024))).resolves.toBeNull();
  expect(decode).not.toHaveBeenCalled();
});
