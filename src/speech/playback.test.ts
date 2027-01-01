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
it("reads replies aloud until turned off, and keeps the choice for the next window", async () => {
  const p = await import("./playback"), seen: boolean[] = [];
  expect(p.spokenReplies()).toBe(true);
  p.onSpokenReplies(on => seen.push(on));
  p.setSpokenReplies(false);
  vi.resetModules(); const next = await import("./playback");
  expect(next.spokenReplies()).toBe(false);
  next.setSpokenReplies(true);
  vi.resetModules(); expect((await import("./playback")).spokenReplies()).toBe(true);
  expect(seen).toEqual([false]);
});
it("starts off for a person who had muted replies in an earlier version", async () => {
  saved.set("yoke.voice.replyMuted", "1");
  expect((await import("./playback")).spokenReplies()).toBe(false);
  saved.set("yoke.voice.replyMuted", "0"); vi.resetModules();
  expect((await import("./playback")).spokenReplies()).toBe(true);
});
it("does not turn word callbacks into audio levels", async () => {
  const p = await import("./playback"); let latest = { active: false, levels: [] as number[] };
  p.onSpeechOutput(state => { latest = state; });
  const playing = { ...IDLE, key: "reply", status: "playing" as const, word: { start: 0, len: 4 } };
  p.updateSpeechOutput(playing); p.updateSpeechOutput(playing);
  expect(latest.levels).toHaveLength(0);
  p.updateSpeechOutput({ ...playing, word: { start: 5, len: 6 } });
  expect(latest.levels).toHaveLength(0);
  p.updateSpeechOutput(IDLE); expect(latest).toEqual({ active: false, levels: [] });
});

it("releases a controller whose automatic preparation rejects", async () => {
  const p = await import("./playback"), source = {}, release = vi.fn();
  p.setSpeakPolicy(source, { eligible: () => true, prepare: async () => { throw Error("capture failed"); }, release });
  p.setSpeakMode(true, source);
  expect(await p.prepareAutomaticReply()).toBeNull();
  expect(release).toHaveBeenCalledOnce();
  p.setSpeakMode(false, source);
});

it('draws measured samples, without inventing amplitudes from words', async () => {
  const p = await import('./playback'); let latest = { active: false, levels: [] as number[] };
  p.onSpeechOutput(state => { latest = state; });
  const playing = { ...IDLE, key: 'measured', status: 'playing' as const, word: { start: 0, len: 12 } };
  p.updateSpeechOutput(playing); expect(latest.levels).toEqual([]);
  const sample = { ...playing, level: { sequence: 1, value: .2 } };
  p.updateSpeechOutput(sample); p.updateSpeechOutput(sample);
  expect(latest.levels).toEqual([.2]);
  p.updateSpeechOutput({ ...sample, level: { sequence: 2, value: .7 } });
  expect(latest).toMatchObject({ levels: [.2, .7] });
  p.updateSpeechOutput({ ...sample, level: { sequence: 3, value: 0 } });
  expect(latest.levels).toEqual([.2, .7, 0]);
  p.updateSpeechOutput(IDLE); expect(latest.levels).toEqual([]);
});
