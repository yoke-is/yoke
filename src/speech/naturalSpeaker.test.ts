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
