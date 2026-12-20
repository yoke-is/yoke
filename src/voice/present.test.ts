import { describe, expect, it } from "vitest";
import type { VoiceView } from "./controller";
import { banner, barHeights, barState, countdownLabel, heldLine, levelHeight } from "./present";

const base: VoiceView = {
  mode: "speak",
  autoSend: true,
  available: true,
  mic: "authorized",
  settingsLink: false,
  problem: null,
  model: null,
  muted: false,
  background: false,
  notice: null,
  starting: false,
  listening: true,
  speaking: false,
  outputPlaying: false,
  pttHeld: false,
  micFailed: false,
  levels: [],
  draft: "",
  interim: "",
  pauseWontSend: false,
  held: null,
  countdown: null,
};

describe("barState", () => {
  it("in Push to talk names the key to draw as a pill, except over a notice", () => {
    expect(barState({ ...base, mode: "ptt", listening: false })).toMatchObject({ caption: "Fn to talk", captionKey: "Fn" });
    const notice = barState({ ...base, mode: "ptt", listening: false, notice: "Switched to Push to talk" });
    expect(notice.caption).toBe("Switched to Push to talk");
    expect(notice.captionKey).toBeUndefined();
  });

  it("is hidden in Send mode and when voice is unavailable", () => {
    expect(barState({ ...base, mode: "send", listening: false }).visible).toBe(false);
    expect(barState({ ...base, available: false }).visible).toBe(false);
  });

  it("shows hearing vs listening from the VAD", () => {
    expect(barState({ ...base, speaking: true })).toMatchObject({ caption: "Hearing you", tone: "hearing", levels: true });
    expect(barState(base)).toMatchObject({ caption: "Listening", tone: "live", levels: true });
  });

  it("says it is transcribing between a pause and its committed words", () => {
    expect(barState({ ...base, interim: "Ship the" })).toMatchObject({ caption: "Transcribing", tone: "busy", levels: true });
    expect(barState({ ...base, interim: "Ship the", speaking: true }).caption).toBe("Hearing you");
  });

  it("shows model download progress", () => {
    expect(barState({ ...base, listening: false, model: { stage: "download", fraction: 0.345 } }).caption).toBe(
      "Downloading speech model 34%",
    );
    expect(barState({ ...base, listening: false, model: { stage: "load", fraction: null } }).caption).toBe("Loading speech model");
  });

  it("a blocked mic wins over everything else", () => {
    const v = { ...base, problem: { kind: "mic-denied", message: "" }, model: { stage: "load" as const, fraction: null } };
    expect(barState(v)).toMatchObject({ caption: "Microphone blocked", tone: "blocked", levels: false });
  });

  it("an unanswered prompt is not called blocked", () => {
    expect(barState({ ...base, problem: { kind: "mic-unanswered", message: "" } }).caption).toBe("Microphone not allowed yet");
  });

  it("a silent mic is flagged while still listening", () => {
    expect(barState({ ...base, problem: { kind: "silent-mic", message: "x" } })).toMatchObject({ caption: "Mic is silent", tone: "warn" });
  });
});

describe("banner", () => {
  it("links to System Settings only when Yoke is listed there", () => {
    const denied = { ...base, problem: { kind: "mic-denied", message: "" } };
    expect(banner({ ...denied, settingsLink: true })?.settings).toBe(true);
    expect(banner({ ...denied, settingsLink: false })?.settings).toBe(false);
    expect(banner({ ...base, problem: { kind: "mic-unanswered", message: "" } })).toMatchObject({ settings: false, retry: true });
    expect(banner({ ...base, problem: { kind: "failed", message: "The mic didn't start." } })).toMatchObject({ retry: true });
    // Push to talk retries by holding, except a model that failed to load.
    expect(banner({ ...base, mode: "ptt", problem: { kind: "failed", message: "" } })).toMatchObject({ retry: false });
    expect(banner({ ...base, mode: "ptt", problem: { kind: "model", message: "" } })).toMatchObject({ retry: true });
    expect(banner(base)).toBeNull();
  });
});

describe("barHeights", () => {
  it("left-pads to n bars, keeps speech marks, and clamps to 1", () => {
    const h = barHeights([{ rms: 0.04, speech: true }, { rms: 4, speech: false }], 4);
    expect(h).toHaveLength(4);
    expect(h[0]).toEqual({ height: 0, speech: false });
    expect(h[2].speech).toBe(true);
    expect(h[2].height).toBeCloseTo(levelHeight(0.04), 6);
    expect(h[3].height).toBe(1);
  });
});

describe("levelHeight", () => {
  it("maps room quiet to zero and keeps normal speech below the top", () => {
    expect(levelHeight(0)).toBe(0);
    expect(levelHeight(0.0005)).toBe(0);
    expect(levelHeight(0.01)).toBeCloseTo(0.33, 2);
    expect(levelHeight(0.1)).toBeCloseTo(0.78, 2);
    expect(levelHeight(0.2)).toBeLessThan(1);
    expect(levelHeight(1)).toBe(1);
  });
});

describe("countdownLabel", () => {
  it("rounds up to whole seconds and never shows 0", () => {
    expect(countdownLabel(1_200)).toBe("Sending in 2s");
    expect(countdownLabel(2_000)).toBe("Sending in 2s");
    expect(countdownLabel(10)).toBe("Sending in 1s");
  });
});

describe("heldLine", () => {
  it("quotes the held words, and counts them when more than one is held", () => {
    expect(heldLine(base)).toBeNull();
    expect(heldLine({ ...base, held: { text: "Bye, five.", count: 1 } })).toBe("Held, not sent: “Bye, five.”");
    expect(heldLine({ ...base, held: { text: "Bye, five.", count: 3 } })).toBe("3 held, not sent. Latest: “Bye, five.”");
  });

  it("says when the check failed for the latest, and how to fix a broken model", () => {
    const model = heldLine({ ...base, held: { text: "Bye, five.", count: 3, unchecked: "model" } });
    expect(model).toBe(
      "Couldn't check the latest was your voice: record your voice again in Settings to fix it. 3 held, not sent. Latest: “Bye, five.”",
    );
    const once = heldLine({ ...base, held: { text: "Bye, five.", count: 1, unchecked: "measure" } });
    expect(once).toBe("Couldn't check the latest was your voice. Held, not sent: “Bye, five.”");
  });
});

it("shows responding or muted from actual output playback", () => {
  const speaking = { ...base, outputPlaying: true, listening: false };
  expect(barState(speaking)).toMatchObject({ caption: "Responding", tone: "responding", levels: false });
  expect(barState(speaking, true)).toMatchObject({ caption: "Muted", tone: "responding", levels: false });
});
