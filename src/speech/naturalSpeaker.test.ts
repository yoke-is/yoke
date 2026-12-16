// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { readAloudSpeakers } from "./naturalSpeaker";
import { createPlayer, type Player } from "./player";
import type { MacSpeaker } from "./macSpeaker";
import type { MeterReply } from "./speaker";

let player: Player | undefined;
afterEach(() => { player?.stop(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function setup(result: string = "audio", authorize = async (): Promise<MeterReply> => ({ ok: true })) {
  const clips: FakeAudio[] = [];
  class FakeAudio {
    muted = false;
    currentTime = 0;
    playbackRate = 1;
    onended = null;
    onerror = null;
    play = vi.fn(async () => {});
    pause = vi.fn();
    removeAttribute = vi.fn();
    constructor(_url: string) { clips.push(this); }
  }
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const mac: MacSpeaker = { id: "mac", billing: "credits", speak: vi.fn(), stop: vi.fn(), preview: vi.fn(), settled: async () => {} };
  const call = vi.fn(async <T>(cmd: string): Promise<T> => (cmd === "tts_natural_preference" ? true : { status: result, clips: [{ mp3_b64: "AA==", words: [] }] }) as T);
  player = createPlayer(readAloudSpeakers(mac, { authorize }, call as Parameters<typeof readAloudSpeakers>[2], vi.fn()));
  const body = document.createElement("div");
  body.innerHTML = "<p>Hello there.</p>";
  return { clips, mac, call, body, player };
}

it("starts Natural audio muted when Speak replies is muted", async () => {
  const x = setup();
  await x.player.play("reply", x.body, { muted: true });
  await vi.waitFor(() => expect(x.clips).toHaveLength(1));
  expect(x.clips[0].muted).toBe(true);
});

it("mutes the same Natural audio without restarting or requesting synthesis again", async () => {
  const x = setup();
  await x.player.play("reply", x.body);
  await vi.waitFor(() => expect(x.clips).toHaveLength(1));
  const audio = x.clips[0];
  audio.currentTime = 1.25;
  x.player.setMuted(true);
  expect(audio.muted).toBe(true);
  x.player.setMuted(false);
  expect(audio.muted).toBe(false);
  expect(audio.currentTime).toBe(1.25);
  expect(audio.pause).not.toHaveBeenCalled();
  expect(x.call.mock.calls.filter(([cmd]) => cmd === "tts_natural")).toHaveLength(1);
});

it("uses the latest mute while awaiting fallback authorization", async () => {
  let release!: (r: MeterReply) => void;
  const authorize = vi.fn(() => new Promise<MeterReply>((resolve) => { release = resolve; }));
  const x = setup("fallback", authorize);
  await x.player.play("reply", x.body);
  await vi.waitFor(() => expect(authorize).toHaveBeenCalledOnce());
  x.player.setMuted(true);
  release({ ok: true });
  await vi.waitFor(() => expect(x.mac.speak).toHaveBeenCalledOnce());
  expect(x.mac.speak).toHaveBeenCalledWith(expect.objectContaining({ muted: true }), expect.anything());
  expect(x.call.mock.calls.filter(([cmd]) => cmd === "tts_natural")).toHaveLength(1);
});

it("keeps Natural pending until synthesis authorizes and audio starts", async () => {
  const x = setup();
  let release!: (r: unknown) => void;
  const original = x.call.getMockImplementation()!;
  x.call.mockImplementation((cmd) => cmd === "tts_natural" ? new Promise(resolve => { release = resolve; }) : original(cmd));
  await x.player.play("reply", x.body);
  expect(x.player.state.status).toBe("charging");
  release({ status: "no_credits" });
  await vi.waitFor(() => expect(x.player.state.status).toBe("refused"));
  expect(x.clips).toHaveLength(0);
});

it("keeps fallback pending until its Mac charge succeeds", async () => {
  let release!: (r: MeterReply) => void;
  const x = setup("fallback", () => new Promise(resolve => { release = resolve; }));
  await x.player.play("reply", x.body);
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  expect(x.player.state.status).toBe("charging");
  release({ ok: true });
  await vi.waitFor(() => expect(x.player.state.status).toBe("playing"));
});

it("keeps automatic redaction when Natural falls back to Mac", async () => {
  const x = setup("paid_fallback");
  const fake = "ghp_" + "SYNTHETIC_TOKEN_ONLY_".repeat(3);
  x.body.innerHTML = `<p>Before ${fake} and after.</p>`;
  await x.player.play("reply", x.body, { redact: true });
  await vi.waitFor(() => expect(x.mac.speak).toHaveBeenCalledOnce());
  const utterance = vi.mocked(x.mac.speak).mock.calls[0][0];
  expect(utterance.text).not.toMatch(/ghp_|SYNTHETIC|TOKEN_ONLY/);
  expect(utterance.text).toHaveLength(x.body.textContent!.length);
});

it("keeps the latest mute while the next Natural paragraph is authorizing", async () => {
  const x = setup();
  x.body.innerHTML = "<p>First paragraph.</p><p>Second paragraph.</p>";
  let release!: (r: unknown) => void, count = 0;
  const original = x.call.getMockImplementation()!;
  x.call.mockImplementation(cmd => cmd === "tts_natural" && ++count > 1 ? new Promise(resolve => { release = resolve; }) : original(cmd));
  await x.player.play("reply", x.body);
  await vi.waitFor(() => expect(x.clips).toHaveLength(1));
  (x.clips[0] as { onended: (() => void) | null }).onended?.();
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  expect(x.player.state.status).toBe("playing");
  x.player.setMuted(true);
  release({ status: "audio", clips: [{ mp3_b64: "AA==", words: [] }] });
  await vi.waitFor(() => expect(x.clips).toHaveLength(2));
  expect(x.clips[1].muted).toBe(true);
  expect(x.player.state.status).toBe("playing");
});

function frames() {
  let pending: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", vi.fn((fn: FrameRequestCallback) => { pending.push(fn); return pending.length; }));
  return () => { const run = pending; pending = []; for (const fn of run) fn(0); };
}

it("feeds the waveform with levels measured from the delivered clip, also while muted", async () => {
  const decoded = new Float32Array(40);
  decoded.fill(0.5, 0, 20);
  decoded.fill(0.2, 20, 40);
  const decode = vi.fn(async () => ({ sampleRate: 1000, numberOfChannels: 1, getChannelData: () => decoded }));
  const x = setup();
  vi.stubGlobal("OfflineAudioContext", class { decodeAudioData = decode; });
  const frame = frames();
  await x.player.play("reply", x.body, { muted: true });
  await vi.waitFor(() => expect(x.clips).toHaveLength(1));
  await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
  await Promise.resolve();
  const audio = x.clips[0];
  audio.currentTime = 0.005;
  frame();
  expect(x.player.state.level?.value).toBeCloseTo(0.5);
  audio.currentTime = 0.025;
  frame();
  expect(x.player.state.level?.value).toBeCloseTo(0.2);
  expect(audio.muted).toBe(true);
  expect(x.call.mock.calls.filter(([cmd]) => cmd === "tts_natural")).toHaveLength(1);
});

it("keeps playing without a waveform when the clip can't be measured", async () => {
  const x = setup();
  vi.stubGlobal("OfflineAudioContext", class { decodeAudioData = async () => { throw new Error("EncodingError"); }; });
  const frame = frames();
  await x.player.play("reply", x.body);
  await vi.waitFor(() => expect(x.player.state.status).toBe("playing"));
  x.clips[0].currentTime = 0.01;
  frame();
  expect(x.player.state.level).toBeUndefined();
  (x.clips[0] as { onended: (() => void) | null }).onended?.();
  await vi.waitFor(() => expect(x.player.state.status).toBe("idle"));
});
