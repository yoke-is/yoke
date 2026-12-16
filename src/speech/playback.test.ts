// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { IDLE } from "./player";
const saved = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) });
beforeEach(() => { vi.resetModules(); saved.clear(); });
it("keeps Speak active until its last visible composer leaves", async () => {
  const p = await import("./playback"), seen: boolean[] = [];
  const a = {}, b = {};
  p.onSpeakMode(on => seen.push(on));
  p.setSpeakMode(true, a); p.setSpeakMode(true, b); p.setSpeakMode(false, a); p.setSpeakMode(false, b);
  expect(seen).toEqual([false, true, false]);
});
it("saves the reply mute choice for the next window", async () => {
  const p = await import("./playback"); p.setRepliesMuted(true);
  vi.resetModules(); expect((await import("./playback")).repliesMuted()).toBe(true);
});
it("does not turn word callbacks into audio levels, including while muted", async () => {
  const p = await import("./playback"); let latest = { active: false, muted: false, levels: [] as number[] };
  p.onSpeechOutput(state => { latest = state; });
  const playing = { ...IDLE, key: "reply", status: "playing" as const, word: { start: 0, len: 4 } };
  p.updateSpeechOutput(playing); p.updateSpeechOutput(playing);
  expect(latest.levels).toHaveLength(0);
  p.updateSpeechOutput({ ...playing, muted: true, word: { start: 5, len: 6 } });
  expect(latest.muted).toBe(true); expect(latest.levels).toHaveLength(0);
  p.updateSpeechOutput(IDLE); expect(latest).toEqual({ active: false, muted: false, levels: [] });
});

it("releases a controller whose automatic preparation rejects", async () => {
  const p = await import("./playback"), source = {}, release = vi.fn();
  p.setSpeakPolicy(source, { eligible: () => true, prepare: async () => { throw Error("capture failed"); }, release });
  p.setSpeakMode(true, source);
  expect(await p.prepareAutomaticReply()).toBeNull();
  expect(release).toHaveBeenCalledOnce();
  p.setSpeakMode(false, source);
});

it('draws measured pre-mute samples, without inventing amplitudes from words', async () => {
  const p = await import('./playback'); let latest = { active: false, muted: false, levels: [] as number[] };
  p.onSpeechOutput(state => { latest = state; });
  const playing = { ...IDLE, key: 'measured', status: 'playing' as const, word: { start: 0, len: 12 } };
  p.updateSpeechOutput(playing); expect(latest.levels).toEqual([]);
  const sample = { ...playing, level: { sequence: 1, value: .2 } };
  p.updateSpeechOutput(sample); p.updateSpeechOutput(sample);
  expect(latest.levels).toEqual([.2]);
  p.updateSpeechOutput({ ...sample, muted: true, level: { sequence: 2, value: .7 } });
  expect(latest).toMatchObject({ muted: true, levels: [.2, .7] });
  p.updateSpeechOutput({ ...sample, level: { sequence: 3, value: 0 } });
  expect(latest.levels).toEqual([.2, .7, 0]);
  p.updateSpeechOutput(IDLE); expect(latest.levels).toEqual([]);
});
