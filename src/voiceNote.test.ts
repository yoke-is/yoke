// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
vi.mock("./app", () => ({ call: (...a: unknown[]) => call(...a) }));

import { observeStop, stopped } from "./stopSignal";
import { cancelVoiceNote, resetVoiceNote, startVoiceNote, stopVoiceNote, voiceNote, voiceOutcome } from "./voiceNote";
import { noteRecording } from "./voice/holder";
import type { Project } from "./logic";

const project = { id: "P1", name: "Site" } as Project;
const KEY = "chat:P1";

/** A stand-in recorder: one chunk of `bytes` arrives when it stops. */
class FakeRecorder extends EventTarget {
  static last: FakeRecorder | null = null;
  static bytes = 1000;
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/mp4";
  options: MediaRecorderOptions | undefined;
  constructor(_s: MediaStream, options?: MediaRecorderOptions) {
    super();
    this.options = options;
    FakeRecorder.last = this;
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    const e = new Event("dataavailable") as Event & { data: Blob };
    e.data = new Blob([new Uint8Array(FakeRecorder.bytes)], { type: "audio/mp4" });
    this.dispatchEvent(e);
    this.dispatchEvent(new Event("stop"));
  }
}

/** 45 s of sound at the speech model's rate: three pieces. */
class FakeOffline {
  constructor(_c: number, _l: number, _r: number) {}
  async decodeAudioData() {
    const ch = new Float32Array(45 * 16000).fill(0.2);
    return { numberOfChannels: 1, length: ch.length, getChannelData: () => ch };
  }
}

const track = { stop: vi.fn() };
const getUserMedia = vi.fn(async () => ({ getTracks: () => [track] }) as unknown as MediaStream);

/** Lets the save and transcription's awaits run. */
async function settle() {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  resetVoiceNote();
  observeStop(false);
  call.mockReset();
  getUserMedia.mockClear();
  track.stop.mockClear();
  FakeRecorder.last = null;
  FakeRecorder.bytes = 1000;
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("OfflineAudioContext", FakeOffline);
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  call.mockImplementation(async (cmd: string) => {
    if (cmd === "library_add") return { id: "01NOTE", kind: "audio", title: "Voice note", mime: "audio/mp4", size: 1000 };
    if (cmd === "voice_transcribe") return " ship it ";
    throw new Error(`unexpected ${cmd}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a voice note", () => {
  it("has the microphone to itself from the ask until it stops, is cancelled or is refused", async () => {
    const asked = startVoiceNote(KEY, project, vi.fn());
    expect(noteRecording()).toBe(true);
    await asked;
    expect(noteRecording()).toBe(true);
    stopVoiceNote();
    await settle();
    expect(noteRecording()).toBe(false);
    await startVoiceNote(KEY, project, vi.fn());
    cancelVoiceNote();
    await settle();
    expect(noteRecording()).toBe(false);
    getUserMedia.mockRejectedValueOnce(new Error("denied"));
    await startVoiceNote(KEY, project, vi.fn());
    expect(noteRecording()).toBe(false);
  });

  it("is kept in the Library, transcribed piece by piece, and put in the box with its pill", async () => {
    const insert = vi.fn();
    await startVoiceNote(KEY, project, insert);
    expect(voiceNote()?.phase.kind).toBe("recording");
    expect(FakeRecorder.last?.options?.audioBitsPerSecond).toBe(64_000);
    await vi.advanceTimersByTimeAsync(65_000);
    stopVoiceNote();
    await settle();
    const add = call.mock.calls.find((c) => c[0] === "library_add");
    expect(add?.[1]).toMatchObject({ id: "P1", item: { kind: "audio", title: "Voice note 1:05", mime: "audio/mp4" } });
    expect(call.mock.calls.filter((c) => c[0] === "voice_transcribe")).toHaveLength(3);
    expect(insert).toHaveBeenCalledWith("lib-01NOTE ship it ship it ship it");
    expect(voiceNote()).toBeNull();
    expect(voiceOutcome(KEY)).toBeNull();
    expect(track.stop).toHaveBeenCalled();
  });

  it("stops at 30 minutes, keeps what was recorded and says why it stopped", async () => {
    const insert = vi.fn();
    await startVoiceNote(KEY, project, insert);
    await vi.advanceTimersByTimeAsync(29 * 60_000 + 58_000);
    expect(FakeRecorder.last?.state).toBe("recording");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeRecorder.last?.state).toBe("inactive");
    await settle();
    expect(call.mock.calls.find((c) => c[0] === "library_add")?.[1]).toMatchObject({ item: { title: "Voice note 30:00" } });
    expect(insert).toHaveBeenCalledWith("lib-01NOTE ship it ship it ship it");
    expect(voiceOutcome(KEY)).toBe("Recording stopped at the 30-minute limit.");
  });

  it("is dropped by Stop: the mic goes off and nothing is kept", async () => {
    const insert = vi.fn();
    await startVoiceNote(KEY, project, insert);
    stopped();
    await settle();
    expect(call).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
    expect(voiceNote()).toBeNull();
  });

  it("is still kept when Stop comes while the note is being saved", async () => {
    let added!: (v: unknown) => void;
    call.mockImplementation((cmd: string) => {
      if (cmd === "library_add") return new Promise((r) => (added = r));
      if (cmd === "voice_transcribe") return Promise.reject({ message: "Stopped. Resume before using voice." });
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    const insert = vi.fn();
    const kept = vi.fn();
    await startVoiceNote(KEY, project, insert, kept);
    stopVoiceNote();
    await settle();
    expect(voiceNote()?.phase.kind).toBe("saving");
    stopped();
    added({ id: "01NOTE", kind: "audio", title: "Voice note", mime: "audio/mp4", size: 1000 });
    await settle();
    expect(kept).toHaveBeenCalledWith("P1", expect.objectContaining({ id: "01NOTE" }));
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert.mock.calls[0][0]).toMatch(/^lib-01NOTE/);
    expect(call.mock.calls.some((c) => c[0] === "voice_transcribe")).toBe(false);
    expect(voiceOutcome(KEY)).toBe("Kept without a transcript: everything was stopped.");
    expect(voiceNote()).toBeNull();
  });

  it("doesn't start while everything is stopped", async () => {
    stopped();
    await startVoiceNote(KEY, project, vi.fn());
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(voiceOutcome(KEY)).toBe("Stopped. Resume before recording.");
  });

  it("is dropped by Cancel", async () => {
    const insert = vi.fn();
    await startVoiceNote(KEY, project, insert);
    cancelVoiceNote();
    await settle();
    expect(call).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(voiceNote()).toBeNull();
  });

  it("is kept without a transcript when the speech model isn't on the Mac, and says so", async () => {
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "library_add") return { id: "01NOTE" };
      throw { kind: "model", message: "Yoke's speech model isn't on this Mac yet." };
    });
    const insert = vi.fn();
    await startVoiceNote(KEY, project, insert);
    stopVoiceNote();
    await settle();
    expect(insert).toHaveBeenCalledWith("lib-01NOTE ");
    expect(voiceOutcome(KEY)).toBe("Kept without a transcript. Yoke's speech model isn't on this Mac yet.");
  });

  it("isn't kept when the Library can't take it, and says why", async () => {
    FakeRecorder.bytes = 25 * 1024 * 1024 + 1;
    const insert = vi.fn();
    await startVoiceNote(KEY, project, insert);
    stopVoiceNote();
    await settle();
    expect(call).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(voiceOutcome(KEY)).toBe("That note is too big for the Library (25 MB at most).");
  });

  it("cancelled while macOS asks for the microphone, stops the stream that arrives after", async () => {
    let grant!: (s: MediaStream) => void;
    getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>((r) => (grant = r)));
    const started = startVoiceNote(KEY, project, vi.fn());
    expect(voiceNote()?.phase.kind).toBe("asking");
    cancelVoiceNote();
    expect(voiceNote()).toBeNull();
    grant({ getTracks: () => [track] } as unknown as MediaStream);
    await started;
    expect(track.stop).toHaveBeenCalled();
    expect(FakeRecorder.last).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("says how to allow the microphone when macOS refuses it, holding nothing", async () => {
    getUserMedia.mockImplementationOnce(async () => {
      throw new Error("NotAllowedError");
    });
    await startVoiceNote(KEY, project, vi.fn());
    expect(voiceNote()).toBeNull();
    expect(voiceOutcome(KEY)).toBe("Yoke couldn't use the microphone. Allow it in System Settings → Privacy & Security → Microphone.");
  });

  it("stops the microphone when the recorder can't start", async () => {
    vi.stubGlobal("MediaRecorder", class {
      constructor() {
        throw new Error("NotSupportedError");
      }
    });
    await startVoiceNote(KEY, project, vi.fn());
    expect(track.stop).toHaveBeenCalled();
    expect(voiceNote()).toBeNull();
    // macOS did allow the microphone: the box doesn't send the person to System Settings.
    expect(voiceOutcome(KEY)).toBe("Yoke couldn't start recording. Try again.");
  });

  it("stops the microphone when a recorder it made won't start", async () => {
    vi.stubGlobal("MediaRecorder", class extends FakeRecorder {
      start() {
        throw new Error("InvalidStateError");
      }
    });
    await startVoiceNote(KEY, project, vi.fn());
    expect(track.stop).toHaveBeenCalled();
    expect(voiceNote()).toBeNull();
    expect(voiceOutcome(KEY)).toBe("Yoke couldn't start recording. Try again.");
  });

  it("records one at a time", async () => {
    await startVoiceNote(KEY, project, vi.fn());
    await startVoiceNote("card:P1:yoke-1", project, vi.fn());
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(voiceNote()?.key).toBe(KEY);
  });
});
