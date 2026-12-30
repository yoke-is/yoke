// @vitest-environment happy-dom
import { setCmdReturnSends } from "../sendKey";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceBackend, VoiceEvent } from "./backend";
import { createVoiceComposer as makeComposer } from "./composer";
import { stopped } from "../stopSignal";
import { SPEAK_TIP } from "./present";
import { ROOM_NOTICE } from "./controller";
// Imported once, as composer.ts imports it: a test that resets modules must not hand later tests a
// fresh copy that the composers they mount don't use.
import { onSpeakPicked, setRepliesMuted, setSpeechPlaying } from "../speech/playback";
import type { TextBox } from "./textBox";
import { noteHasMic, voiceMoved } from "./holder";

const flush = () => new Promise((r) => setTimeout(r, 0));

// A composer runs a ticker until it is destroyed. One a test leaves running fires after the test
// environment is gone and renders into a missing document, which fails the whole run, so every
// composer made here is destroyed after its test.
const alive = new Set<ReturnType<typeof makeComposer>>();
const createVoiceComposer: typeof makeComposer = (...args) => {
  const vc = makeComposer(...args);
  const destroy = vc.destroy.bind(vc);
  vc.destroy = () => {
    alive.delete(vc);
    destroy();
  };
  alive.add(vc);
  return vc;
};
function destroyAlive() {
  try {
    for (const vc of [...alive]) vc.destroy();
  } finally {
    // The reply-audio mute is shared by every composer; each test starts unmuted.
    setRepliesMuted(false);
  }
}
afterEach(destroyAlive);

/** The event shape of yoke-07q: about seven seconds of unbroken speech, so the VAD closes no
 *  segment, then a pause. Interim decodes arrive every ~0.9 s while the speaker talks. */
const unbrokenSpeech: VoiceEvent[] = [
  { type: "speaking", speaking: true },
  { type: "level", rms: 0.08 },
  { type: "interim", text: "I should be able to" },
  { type: "level", rms: 0.09 },
  { type: "interim", text: "I should be able to just talk to it." },
  { type: "interim", text: "I should be able to just talk to it. Here it is." },
];

async function mount(mode = "speak", start: VoiceBackend["start"] = async () => "MacBook Microphone", sending: () => void | Promise<void> = () => {}) {
  const sent: string[] = [];
  const send = (t: string) => {
    sent.push(t);
    return sending();
  };
  let emit: (e: VoiceEvent) => void = () => {};
  const backend: VoiceBackend = {
    status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
    prepare: async () => {},
    start,
    stop: async () => "",
    openSettings: async () => {},
    onEvent: async (cb) => ((emit = cb), () => {}),
  };
  const prefs = { get: (k: string) => (k === "yoke.voice.mode" ? mode : null), set: () => {} };
  const vc = createVoiceComposer({ send, backend, prefs });
  document.body.append(vc.el);
  await vc.controller.init();
  await flush();
  const live = () => vc.el.querySelector(".vc-interim")!.textContent!.trim();
  return { vc, sent, emit: (e: VoiceEvent) => emit(e), box: () => vc.el.querySelector<TextBox>(".vc-text")!.value, live };
}

describe("Speak mode composer (yoke-07q)", () => {
  it("shows the words while they are still being spoken, before any pause", async () => {
    const { live, emit } = await mount();
    expect(live()).toBe("");
    for (const e of unbrokenSpeech) emit(e);
    expect(live()).toBe("I should be able to just talk to it. Here it is.");
  });

  it("draws the live words inline after the draft, not on a line of their own", async () => {
    const { vc, box, emit } = await mount();
    emit({ type: "partial", text: "First thing." });
    emit({ type: "interim", text: "Here it is" });
    const field = vc.el.querySelector(".vc-field")!;
    expect(field.querySelector(".vc-ghost")!.textContent).toBe("First thing. Here it is");
    expect(field.querySelector(".vc-ghost-draft")!.textContent).toBe("First thing.");
    expect(field.querySelector(".vc-interim")!.textContent).toBe(" Here it is");
    expect(field.getAttribute("data-scroll-managed")).toBe("true");
    expect(box()).toBe("First thing.");
    expect(vc.el.querySelector(".vc-live")).toBeNull();
    emit({ type: "partial", text: "Here it is." });
    expect(box()).toBe("First thing. Here it is.");
    expect(field.querySelector(".vc-interim")!.textContent).toBe("");
    expect(field.getAttribute("data-scroll-managed")).toBe("false");
  });

  it("commits the words to the draft at the pause, once", async () => {
    const { box, live, emit } = await mount();
    emit({ type: "partial", text: "First thing." });
    for (const e of unbrokenSpeech) emit(e);
    expect(box()).toBe("First thing.");
    emit({ type: "speaking", speaking: false });
    emit({ type: "partial", text: "I should be able to just talk to it, here it is." });
    emit({ type: "speech-end" });
    expect(box()).toBe("First thing. I should be able to just talk to it, here it is.");
    expect(live()).toBe("");
  });

  it("typing edits the draft only; the spoken words follow it at the pause", async () => {
    const { vc, box, emit } = await mount();
    emit({ type: "partial", text: "First thing." });
    for (const e of unbrokenSpeech) emit(e);
    const text = vc.el.querySelector<TextBox>(".vc-text")!;
    text.value = "First thing!";
    text.dispatchEvent(new Event("input"));
    emit({ type: "interim", text: "I should be able to just talk to it. Here it is. Yes" });
    expect(box()).toBe("First thing!");
    emit({ type: "partial", text: "I should be able to just talk to it. Here it is. Yes." });
    expect(box()).toBe("First thing! I should be able to just talk to it. Here it is. Yes.");
  });

  it("Send sends the draft; words still being spoken become the next draft", async () => {
    const { vc, sent, box, live, emit } = await mount();
    emit({ type: "partial", text: "First thing." });
    for (const e of unbrokenSpeech) emit(e);
    vc.controller.sendNow();
    await flush();
    expect(sent).toEqual(["First thing."]);
    expect(live()).not.toBe("");
    emit({ type: "partial", text: "I should be able to just talk to it." });
    expect(box()).toBe("I should be able to just talk to it.");
  });

  it("drops live words a pause decodes to nothing, or a stop leaves behind", async () => {
    const { live, emit } = await mount();
    emit({ type: "interim", text: "Hmm" });
    emit({ type: "speech-end" });
    expect(live()).toBe("");
    emit({ type: "interim", text: "Hmm" });
    emit({ type: "final", text: "" });
    expect(live()).toBe("");
  });

  it("a pause after typing counts down 3 s for a finished sentence, paused while typing goes on", async () => {
    // The composer reads Date.now(); stopping the clock keeps a busy machine from eating into the 3 s.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { vc, emit } = await mount();
      const text = vc.el.querySelector<TextBox>(".vc-text")!;
      text.value = "Ship the memo.";
      text.dispatchEvent(new Event("input"));
      emit({ type: "speech-end" });
      expect(vc.controller.view().countdown).toMatchObject({ paused: true, remainingMs: 3_000 });
      text.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
      vi.setSystemTime(Date.now() + 1_000);
      expect(vc.controller.view().countdown).toMatchObject({ paused: true, remainingMs: 3_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a stop turns voice off and drops a pending countdown send, keeping the draft", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { vc, sent, emit, box } = await mount();
      const text = vc.el.querySelector<TextBox>(".vc-text")!;
      text.value = "Ship the memo.";
      text.dispatchEvent(new Event("input"));
      emit({ type: "speech-end" });
      expect(vc.controller.view().countdown).not.toBeNull();
      stopped();
      expect(vc.controller.view().mode).toBe("send");
      expect(vc.controller.view().countdown).toBeNull();
      vi.setSystemTime(Date.now() + 10_000);
      vc.controller.tick();
      await flush();
      expect(sent).toEqual([]);
      expect(box()).toBe("Ship the memo.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a destroyed composer no longer hears the stop", async () => {
    const { vc } = await mount();
    vc.destroy();
    const setMode = vi.spyOn(vc.controller, "setMode");
    stopped();
    expect(setMode).not.toHaveBeenCalled();
  });

  it("shows the countdown with a Return chip and immediate-send hint", async () => {
    const { vc, emit } = await mount();
    const hint = () => vc.el.querySelector(".vc-hint")!.textContent;
    expect(hint()).toBe("");
    emit({ type: "partial", text: "What should we ship next?" });
    emit({ type: "speech-end" });
    expect(vc.el.querySelector(".vc-state")!.textContent).toBe("Sending in 3s");
    expect(hint()).toBe("↩ to send now");
    expect(vc.el.querySelector(".vc-hint kbd")?.getAttribute("aria-label")).toBe("Return");
    expect(vc.el.querySelector(".vc-row")!.textContent).not.toMatch(/Sending/);
    expect(vc.el.querySelector(".vc-countdown, .vc-ring")).toBeNull();
  });

  it("a click, a caret key or select-all in the box pauses a running countdown", async () => {
    for (const fire of [
      (t: TextBox) => t.dispatchEvent(new Event("pointerdown")),
      (t: TextBox) => t.dispatchEvent(new KeyboardEvent("keydown", { key: "End" })),
      (t: TextBox) => t.dispatchEvent(new KeyboardEvent("keydown", { key: "a", metaKey: true })),
    ]) {
      const { vc, emit } = await mount();
      emit({ type: "partial", text: "Ship the memo." });
      emit({ type: "speech-end" });
      expect(vc.controller.view().countdown).toMatchObject({ paused: false });
      fire(vc.el.querySelector<TextBox>(".vc-text")!);
      expect(vc.controller.view().countdown).toMatchObject({ paused: true });
      vc.el.remove();
    }
  });
});

describe("room-conversation notice", () => {
  it("shows in the listening bar, as a sentence that may wrap, until Speak is clicked", async () => {
    const { vc } = await mount("speak");
    vc.controller.noteRoomConversation();
    vc.controller.noteRoomConversation();
    await flush();
    const bar = vc.el.querySelector<HTMLElement>(".vc-listen")!;
    expect(bar.textContent).toContain("Switched to Push to talk: I was hearing room conversation. Click Speak to turn it back on.");
    expect(bar.hasAttribute("data-notice")).toBe(true);
    vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="speak"]')!.click();
    expect(bar.hasAttribute("data-notice")).toBe(false);
    expect(bar.textContent).not.toContain("Switched to Push to talk");
    vc.destroy();
  });
});

describe("selecting Speak", () => {
  it("counts a click on Speak as a selection, but not a composer restoring Speak", async () => {
    let picks = 0;
    const off = onSpeakPicked(() => void picks++);
    const { vc } = await mount("speak");
    expect(picks).toBe(0);
    vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="send"]')!.click();
    expect(picks).toBe(0);
    vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="speak"]')!.click();
    expect(picks).toBe(1);
    off(); vc.destroy();
  });

  it("counts a click on Speak that retries a failed mic as a selection", async () => {
    let picks = 0;
    const off = onSpeakPicked(() => void picks++);
    const { vc } = await mount("speak", async () => { throw { kind: "failed", message: "The mic didn't start." }; });
    await flush();
    const speak = vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="speak"]')!;
    expect(speak.dataset.mic).toBe("error");
    speak.click();
    expect(picks).toBe(1);
    off(); vc.destroy();
  });
});

describe("Speak paused while Yoke is in the background", () => {
  const speak = (vc: { el: HTMLElement }) => vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="speak"]')!;

  it("is not amber and says why on blur or a hidden window, and is live again on focus", async () => {
    const { vc } = await mount("speak");
    expect(speak(vc).dataset.mic).toBe("live");
    window.dispatchEvent(new Event("blur"));
    await flush();
    expect(speak(vc).dataset.mic).toBe("");
    expect(speak(vc).title).toBe("Paused while Yoke is in the background");
    expect(vc.controller.view().listening).toBe(false);
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(speak(vc).dataset.mic).toBe("live");
    expect(speak(vc).title).toBe(SPEAK_TIP);
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(speak(vc).dataset.mic).toBe("");
    // Shown again with focus kept (no focus event): live again.
    delete (document as { hidden?: boolean }).hidden;
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(speak(vc).dataset.mic).toBe("live");
    vc.destroy();
  });

  it("starts paused when the window opens without focus", async () => {
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { vc } = await mount("speak");
    focused.mockRestore();
    expect(speak(vc).dataset.mic).toBe("");
    expect(vc.controller.view().listening).toBe(false);
    vc.destroy();
  });
});

describe("mode buttons carry the mic's state (amber live, red failed)", () => {
  const mic = (vc: { el: HTMLElement }) =>
    Object.fromEntries([...vc.el.querySelectorAll<HTMLButtonElement>(".vc-modes button")].map((b) => [b.dataset.mode, b.dataset.mic ?? ""]));

  it("has no separate mic button; Speak is amber the whole time it's the mode", async () => {
    const { vc, emit } = await mount("speak");
    expect(vc.el.querySelector(".vc-mic")).toBeNull();
    expect(mic(vc)).toEqual({ send: "", ptt: "", speak: "live" });
    emit({ type: "speaking", speaking: true });
    expect(mic(vc).speak).toBe("live");
    vc.controller.setMode("send");
    expect(mic(vc)).toEqual({ send: "", ptt: "", speak: "" });
    vc.destroy();
  });

  it("Push to talk is neutral, amber only while its button is held", async () => {
    const { vc } = await mount("ptt");
    const ptt = vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="ptt"]')!;
    expect(mic(vc)).toEqual({ send: "", ptt: "", speak: "" });
    ptt.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0 }));
    expect(vc.controller.view().pttHeld).toBe(true);
    expect(mic(vc).ptt).toBe("live");
    vc.controller.setPlayback(true);
    expect(mic(vc).ptt).toBe("");
    vc.controller.setPlayback(false);
    const up = vi.spyOn(vc.controller, "pttUp");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 1_000);
    ptt.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
    expect(up).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
    await flush();
    expect(mic(vc).ptt).toBe("");
    vc.destroy();
  });

  it("a click or double-click on Push to talk sends nothing, and only the main button holds", async () => {
    // A press shorter than the minimum hold is a click; a stopped clock keeps a busy machine
    // from stretching this press past it.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { vc, sent, emit } = await mount("ptt");
      const ptt = vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="ptt"]')!;
      vc.controller.typed("Not yet.");
      for (let i = 0; i < 2; i++) {
        ptt.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0 }));
        await flush();
        ptt.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
        ptt.click();
        await flush();
        emit({ type: "final", text: "" });
        await flush();
        await flush();
      }
      expect(sent).toEqual([]);
      expect(vc.controller.view().draft).toBe("Not yet.");
      ptt.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, button: 2 }));
      expect(vc.controller.view().pttHeld).toBe(false);
      vc.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("in Push to talk, a failed hold stays red after release, and the next hold tries the mic again", async () => {
    let starts = 0;
    const { vc, sent } = await mount("ptt", async () => {
      starts++;
      throw { kind: "failed", message: "The mic didn't start." };
    });
    vc.controller.typed("Half a thought,");
    const ptt = vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="ptt"]')!;
    const hold = async () => {
      ptt.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0 }));
      await flush();
      await flush();
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 1_000);
      ptt.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
      vi.restoreAllMocks();
      ptt.click();
      await flush();
    };
    await hold();
    expect(starts).toBe(1);
    expect(mic(vc).ptt).toBe("error");
    const bannerEl = vc.el.querySelector<HTMLElement>(".vc-banner")!;
    expect(bannerEl.hidden).toBe(false);
    expect(bannerEl.textContent).toContain("The mic didn't start.");
    // Holding is the retry here; a Try again link would only hide the error.
    expect([...bannerEl.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Try again")!.hidden).toBe(true);
    await hold();
    expect(starts).toBe(2);
    expect(mic(vc).ptt).toBe("error");
    // Nothing was said, so the typed half isn't sent.
    expect(sent).toEqual([]);
    expect(vc.controller.view().draft).toBe("Half a thought,");
    vc.destroy();
  });

  it("shows a mic error red on the selected mode, and that button tries again", async () => {
    for (const kind of ["mic-denied", "failed"]) {
      let starts = 0;
      const { vc } = await mount("speak", async () => {
        starts++;
        throw { kind, message: "The mic didn't start." };
      });
      await flush();
      expect(mic(vc)).toEqual({ send: "", ptt: "", speak: "error" });
      vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="speak"]')!.click();
      await flush();
      await flush();
      expect(starts).toBe(2);
      vc.destroy();
    }
  });
});

describe("a composer that listens only while on the page (yoke-1x6)", () => {
  async function onPage(mode: string) {
    const calls: string[] = [];
    const backend: VoiceBackend = {
      status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
      prepare: async () => {},
      start: async () => (calls.push("start"), "MacBook Microphone"),
      stop: async () => (calls.push("stop"), ""),
      openSettings: async () => {},
      onEvent: async () => () => {},
    };
    const prefs = { get: (k: string) => (k === "yoke.voice.mode" ? mode : null), set: () => {} };
    const vc = createVoiceComposer({ send: () => {}, backend, prefs, onlyOnScreen: true });
    const show = async (on: boolean) => {
      if (on) document.body.append(vc.el);
      else vc.el.remove();
      vc.refreshFront();
      await flush();
    };
    await vc.controller.init();
    await show(true);
    return { vc, calls, show };
  }
  const ptt = (type: "keydown" | "keyup") => window.dispatchEvent(new KeyboardEvent(type, { key: "Fn", code: "Fn" }));

  it("pauses Speak while it is off the page (the Board), and listens again back on Chat", async () => {
    const { vc, calls, show } = await onPage("speak");
    expect(vc.controller.view().background).toBe(false);
    expect(calls).toEqual(["start"]);
    await show(false);
    expect(vc.controller.view().background).toBe(true);
    expect(calls).toEqual(["start", "stop"]);
    await show(true);
    expect(vc.controller.view().background).toBe(false);
    expect(calls).toEqual(["start", "stop", "start"]);
    vc.destroy();
  });

  it("ignores push to talk while it is off the page, and drops a hold when it leaves", async () => {
    const { vc, calls, show } = await onPage("ptt");
    await show(false);
    ptt("keydown");
    await flush();
    expect(vc.controller.view().pttHeld).toBe(false);
    expect(calls).toEqual([]);
    ptt("keyup");
    await show(true);
    ptt("keydown");
    await flush();
    expect(vc.controller.view().pttHeld).toBe(true);
    await show(false);
    expect(vc.controller.view().pttHeld).toBe(false);
    vc.destroy();
  });
});

describe("the composer in a narrow window", () => {
  it("wraps its bottom row inside the box, and tightens the mode buttons when the box is narrow", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(`${__dirname}/voice.css`, "utf8");
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    const { vc } = await mount("send");
    try {
      expect(getComputedStyle(vc.el.querySelector<HTMLElement>(".vc-row")!).flexWrap).toBe("wrap");
      // happy-dom doesn't evaluate container queries; check the rule is there.
      expect(css).toMatch(/\.vc-box \{[^}]*container-type: inline-size/);
      expect(css).toMatch(/@container \(max-width: 300px\) \{[^@]*\.vc-modes button \{ padding: 4px 6px;/);
    } finally {
      style.remove();
      vc.el.remove();
    }
  });
});

describe("marked words in the draft", () => {
  it("draws the runs `marks` picks out as pills over the typed draft, and redraws as it changes", async () => {
    const backend: VoiceBackend = {
      status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
      prepare: async () => {},
      start: async () => "MacBook Microphone",
      stop: async () => "",
      openSettings: async () => {},
      onEvent: async () => () => {},
    };
    const prefs = { get: (k: string) => (k === "yoke.voice.mode" ? "send" : null), set: () => {} };
    const marks = (t: string) => t.split(/(@improver\b)/).filter(Boolean).map((text) => ({ text, mark: text === "@improver" ? ("pill" as const) : undefined }));
    const vc = createVoiceComposer({ send: () => {}, backend, prefs, marks });
    document.body.append(vc.el);
    await vc.controller.init();
    const text = vc.el.querySelector<TextBox>(".vc-text")!;
    const type = async (value: string) => {
      text.value = value;
      text.dispatchEvent(new Event("input"));
      await flush();
    };
    const draft = () => vc.el.querySelector(".vc-ghost-draft")!;
    await type("@improver please look");
    expect([...draft().querySelectorAll(".vc-mark")].map((m) => m.textContent)).toEqual(["@improver"]);
    // The layer's words still match the box exactly, so the pill sits over the typed name.
    expect(draft().textContent).toBe("@improver please look");
    await type("@improve please look");
    expect(draft().querySelectorAll(".vc-mark")).toHaveLength(0);
    expect(draft().textContent).toBe("@improve please look");
    vc.destroy();
    vc.el.remove();
  });

  it("draws code runs in the box itself, with dim backticks, and the layer's copy of the words alike", async () => {
    const backend: VoiceBackend = {
      status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
      prepare: async () => {},
      start: async () => "MacBook Microphone",
      stop: async () => "",
      openSettings: async () => {},
      onEvent: async () => () => {},
    };
    const prefs = { get: (k: string) => (k === "yoke.voice.mode" ? "send" : null), set: () => {} };
    const marks = (t: string) => t.split(/(`)/).filter(Boolean).map((text, i, all) => ({ text, mark: text === "`" ? ("tick" as const) : all[i - 1] === "`" && all[i + 1] === "`" ? ("code" as const) : undefined }));
    const vc = createVoiceComposer({ send: () => {}, backend, prefs, marks });
    document.body.append(vc.el);
    await vc.controller.init();
    const text = vc.el.querySelector<TextBox>(".vc-text")!;
    const draft = () => vc.el.querySelector(".vc-ghost-draft")!;
    text.value = "run `npm test` now";
    text.dispatchEvent(new Event("input"));
    await flush();
    for (const drawn of [text, draft()]) {
      const code = [...drawn.querySelectorAll(".vc-code")];
      expect(code.map((c) => c.textContent)).toEqual(["`npm test`"]);
      expect([...code[0].querySelectorAll(".vc-tick")].map((t) => t.textContent)).toEqual(["`", "`"]);
      expect(drawn.textContent).toBe("run `npm test` now");
    }
    expect(text.value).toBe("run `npm test` now");
    text.value = "run npm test now";
    text.dispatchEvent(new Event("input"));
    await flush();
    expect(text.querySelectorAll(".vc-code")).toHaveLength(0);
    expect(draft().querySelectorAll(".vc-code")).toHaveLength(0);
    vc.destroy();
    vc.el.remove();
  });
});

it("Return on the voice-mode control sends a counting draft immediately", async () => {
  const { vc, sent, emit } = await mount();
  try {
    emit({ type: "partial", text: "Ship the memo." });
    emit({ type: "speech-end" });
    expect(vc.controller.view().countdown).not.toBeNull();
    const speak = vc.el.querySelector<HTMLButtonElement>('[data-mode="speak"]')!;
    speak.focus();
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    speak.dispatchEvent(key);
    await flush();
    expect(key.defaultPrevented).toBe(true);
    expect(sent).toEqual(["Ship the memo."]);
    expect(vc.controller.view().countdown).toBeNull();
  } finally { vc.destroy(); }
});

it("Return sends a countdown while focus is on the page", async () => {
  document.body.replaceChildren();
  const { vc, sent, emit } = await mount();
  try {
    emit({ type: "partial", text: "Ship the memo." }); emit({ type: "speech-end" });
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    document.body.dispatchEvent(key); await flush();
    expect(key.defaultPrevented).toBe(true); expect(sent).toEqual(["Ship the memo."]);
  } finally { vc.destroy(); }
});
it("where ⌘Return sends, a countdown goes at once on ⌘Return and not on Return, and its hint says so", async () => {
  document.body.replaceChildren();
  setCmdReturnSends(true);
  const { vc, sent, emit } = await mount();
  try {
    emit({ type: "partial", text: "Ship the memo." }); emit({ type: "speech-end" });
    expect(vc.el.querySelector(".vc-hint")!.textContent).toBe("⌘↩ to send now");
    expect(vc.el.querySelector(".vc-hint kbd")!.getAttribute("aria-label")).toBe("⌘Return");
    const press = async (init: KeyboardEventInit) => {
      const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
      document.body.dispatchEvent(key); await flush();
      return key.defaultPrevented;
    };
    expect(await press({})).toBe(false); expect(sent).toEqual([]);
    expect(await press({ metaKey: true })).toBe(true); expect(sent).toEqual(["Ship the memo."]);
  } finally { setCmdReturnSends(false); vc.destroy(); }
});
it("Return on a mode control does not send a paused countdown", async () => {
  const { vc, sent, emit } = await mount();
  try {
    emit({ type: "partial", text: "Ship the memo." }); emit({ type: "speech-end" });
    vc.controller.gesture();
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    vc.el.querySelector('[data-mode="speak"]')!.dispatchEvent(key); await flush();
    expect(key.defaultPrevented).toBe(false); expect(sent).toEqual([]);
  } finally { vc.destroy(); }
});

it("page Return sends only the most recently active visible composer", async () => {
  document.body.replaceChildren();
  const first = await mount(), second = await mount();
  try {
    for (const fixture of [first, second]) {
      fixture.emit({ type: "partial", text: "Ship the memo." }); fixture.emit({ type: "speech-end" });
    }
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    expect(first.sent).toEqual([]); expect(second.sent).toEqual(["Ship the memo."]);
  } finally { first.vc.destroy(); second.vc.destroy(); }
});
it("the countdown shortcut preserves Enter on links and custom controls", async () => {
  document.body.replaceChildren();
  const { vc, sent, emit } = await mount();
  try {
    emit({ type: "partial", text: "Ship the memo." }); emit({ type: "speech-end" });
    for (const element of [Object.assign(document.createElement("a"), { href: "#help" }), document.createElement("summary"), Object.assign(document.createElement("div"), { tabIndex: 0 })]) {
      document.body.append(element);
      const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      element.dispatchEvent(key); await flush();
      expect(key.defaultPrevented).toBe(false); expect(sent).toEqual([]);
      element.remove();
    }
  } finally { vc.destroy(); }
});

it("page Return still serves a countdown when a newer composer is idle", async () => {
  document.body.replaceChildren();
  const first = await mount(), second = await mount();
  try {
    first.emit({ type: "partial", text: "Ship the memo." }); first.emit({ type: "speech-end" });
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush(); expect(first.sent).toEqual(["Ship the memo."]); expect(second.sent).toEqual([]);
  } finally { first.vc.destroy(); second.vc.destroy(); }
});

it("does not mark the Speak microphone live during reply playback", async () => {
  const { vc, emit } = await mount();
  try {
    setSpeechPlaying(true); await flush();
    expect(vc.el.querySelector<HTMLElement>('[data-mode="speak"]')!.dataset.mic).toBe("");
    expect(vc.el.querySelector<HTMLElement>('[data-mode="speak"]')!.title).toBe("Paused while Yoke speaks");
  } finally { emit({ type: "final", text: "" }); setSpeechPlaying(false); vc.destroy(); }
});

it("updates the Speak source when an initialized composer attaches or detaches", async () => {
  vi.resetModules();
  const { createVoiceComposer } = await import("./composer"), playback = await import("../speech/playback");
  const seen: boolean[] = []; const un = playback.onSpeakEligibility(on => seen.push(on));
  const vc = createVoiceComposer({ send() {}, prefs: { get: key => key === "yoke.voice.mode" ? "speak" : null, set() {} }, backend: {
    status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
    prepare: async () => {}, start: async () => "Microphone", stop: async () => "", openSettings: async () => {}, onEvent: async () => () => {},
  } });
  // Made from a fresh module, so the file's cleanup can't see it: it is destroyed here whatever happens.
  try {
    await vc.controller.init(); vc.controller.setBackground(false);
    document.body.append(vc.el); await flush(); expect(seen.at(-1)).toBe(true);
    vc.el.remove(); await flush(); expect(seen.at(-1)).toBe(false);
  } finally { vc.destroy(); un(); }
});

describe("reply audio mute", () => {
  it("is one toggle with a fixed name and a pressed state, and says muted audio is still charged", async () => {
    setRepliesMuted(false);
    const { vc } = await mount("speak");
    const mute = vc.el.querySelector<HTMLButtonElement>(".vc-mute")!;
    expect([mute.getAttribute("aria-label"), mute.getAttribute("aria-pressed")]).toEqual(["Mute reply audio", "false"]);
    expect(mute.title).toBe("Mute reply audio. Muted replies still play silently and use credits as usual.");
    mute.click();
    await flush();
    expect([mute.getAttribute("aria-label"), mute.getAttribute("aria-pressed")]).toEqual(["Mute reply audio", "true"]);
    expect(mute.title).toBe("Reply audio is muted. Replies still play silently and use credits as usual.");
    mute.click();
    await flush();
    expect(mute.getAttribute("aria-pressed")).toBe("false");
  });

  it("Speak's tooltip says replies read aloud use credits, muted too", async () => {
    const { vc } = await mount("speak");
    expect(vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="speak"]')!.title).toBe(SPEAK_TIP);
  });
});

it("the cleanup after each test destroys a composer the test left running", async () => {
  const { vc } = await mount("speak");
  vc.controller.setBackground(false);
  expect(vc.controller.canStartAutomaticReply()).toBe(true);
  destroyAlive();
  expect(alive.size).toBe(0);
  expect(vc.el.isConnected).toBe(false);
  // Destroyed, it can't start a reply, so a late tick has nothing to render.
  expect(vc.controller.canStartAutomaticReply()).toBe(false);
});

describe("Push to talk names its key as a pill", () => {
  const pill = (node: Element) => node.querySelector("kbd.talk-key")?.textContent;
  afterEach(() => localStorage.removeItem("yoke.voice.talkKey"));

  it("the mode button and the hint read '[Fn] to talk', without the word Push", async () => {
    const { vc } = await mount("ptt");
    const button = vc.el.querySelector('.vc-modes button[data-mode="ptt"]')!;
    const hint = vc.el.querySelector(".vc-state")!;
    expect(pill(button)).toBe("Fn");
    expect(button.textContent).toBe("Fn to talk");
    expect(pill(hint)).toBe("Fn");
    expect(hint.textContent).toBe("Fn to talk");
    expect(vc.el.querySelector(".vc-row")!.textContent).not.toMatch(/Push/);
    // The mode keeps its name for screen readers, with the visible words in it.
    expect(button.getAttribute("aria-label")).toBe("Push to talk: hold Fn to talk");
  });

  it("outside Push to talk, the button's tooltip and accessible name say the key works once it's chosen", async () => {
    const { vc } = await mount("send");
    const button = vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="ptt"]')!;
    expect(button.title).toBe("Push to talk: choose it, then hold Fn to talk");
    expect(button.getAttribute("aria-label")).toBe("Push to talk: choose it, then hold Fn to talk");
    vc.controller.setMode("ptt");
    await flush();
    expect(button.title).toBe("Hold to talk, or hold Fn");
    expect(button.getAttribute("aria-label")).toBe("Push to talk: hold Fn to talk");
  });

  it("both follow the key chosen in Settings", async () => {
    const { vc } = await mount("ptt");
    localStorage.setItem("yoke.voice.talkKey", "MetaLeft");
    document.dispatchEvent(new Event("yoke:talk-key-changed"));
    expect(pill(vc.el.querySelector('.vc-modes button[data-mode="ptt"]')!)).toBe("left ⌘");
    expect(vc.el.querySelector(".vc-state")!.textContent).toBe("left ⌘ to talk");
    expect(vc.el.querySelector('.vc-modes button[data-mode="ptt"]')!.getAttribute("aria-label")).toBe("Push to talk: hold left ⌘ to talk");
  });

  it("a notice in Push to talk is plain text, and the pill comes back after it", async () => {
    const { vc } = await mount("speak");
    vc.controller.noteRoomConversation();
    vc.controller.noteRoomConversation();
    await flush();
    const hint = vc.el.querySelector(".vc-state")!;
    expect(vc.controller.view().mode).toBe("ptt");
    expect(hint.textContent).toBe(ROOM_NOTICE);
    expect(pill(hint)).toBeUndefined();
    vc.controller.setMode("send");
    vc.controller.setMode("ptt");
    await flush();
    expect(pill(hint)).toBe("Fn");
    expect(hint.textContent).toBe("Fn to talk");
  });
});

describe("two composers on the page", () => {
  const page = () => {
    const starts: string[] = [];
    const saved = new Map<string, string>();
    const shared = { get: (k: string) => saved.get(k) ?? null, set: (k: string, v: string) => void saved.set(k, v) };
    const make = (name: string, mode: string, standsBy: boolean) => {
      saved.set("yoke.voice.mode", mode);
      const backend: VoiceBackend = {
        status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
        prepare: async () => {}, start: async () => (starts.push(`${name} on`), "Mic"), stop: async () => (starts.push(`${name} off`), ""),
        openSettings: async () => {}, onEvent: async () => () => {},
      };
      const vc = createVoiceComposer({ send: () => {}, backend, onlyOnScreen: true, standsBy, prefs: shared });
      document.body.append(vc.el);
      vc.refreshFront();
      return vc;
    };
    return { starts, make };
  };
  const use = (vc: ReturnType<typeof makeComposer>) => vc.el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));

  it("keeps Speak listening in the first until the other is used, and gives it back once that one is gone", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { starts, make } = page();
    const chat = make("chat", "speak", false);
    await vi.waitFor(() => expect(starts).toEqual(["chat on"]));
    const card = make("card", "speak", true);
    await card.controller.init();
    await flush();
    expect(starts).toEqual(["chat on"]);
    use(card);
    await vi.waitFor(() => expect(starts).toEqual(expect.arrayContaining(["chat on", "chat off", "card on"])));
    expect(chat.el.querySelector(".vc-listen")!.textContent).toContain("Click this box to talk here");
    use(chat);
    await vi.waitFor(() => expect(starts.filter((s) => s === "chat on")).toHaveLength(2));
    use(card);
    await vi.waitFor(() => expect(starts.filter((s) => s === "chat off")).toHaveLength(2));
    card.destroy();
    card.el.remove();
    await vi.waitFor(() => expect(starts.filter((s) => s === "chat on")).toHaveLength(3));
    chat.el.remove();
  });

  it("turns Speak off in both when Send is picked in either, so going back doesn't reopen the mic", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { starts, make } = page();
    const chat = make("chat", "speak", false);
    await vi.waitFor(() => expect(starts).toEqual(["chat on"]));
    const card = make("card", "speak", true);
    await card.controller.init();
    card.controller.setMode("send");
    await vi.waitFor(() => expect(starts).toEqual(["chat on", "chat off"]));
    use(chat);
    await flush();
    expect([chat.controller.view().mode, card.controller.view().mode]).toEqual(["send", "send"]);
    expect(starts).toEqual(["chat on", "chat off"]);
    card.controller.setAutoSend(false);
    expect(chat.controller.view().autoSend).toBe(false);
    chat.el.remove();
    card.el.remove();
  });

  it("gives the voice to one whose mode button is pressed, which WebKit doesn't focus", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { starts, make } = page();
    const card = make("card", "speak", true);
    await card.controller.init();
    await flush();
    expect(starts).toEqual([]);
    card.el.querySelector(".vc-row button")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await vi.waitFor(() => expect(starts).toEqual(["card on"]));
    card.el.remove();
  });

  it("counts room conversation across both, and tells the one in use, whichever was built last", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { make } = page();
    const card = make("card", "speak", true);
    const chat = make("chat", "speak", false);
    await Promise.all([card.controller.init(), chat.controller.init()]);
    use(card);
    // The chat's handler is the one told; the card holds the voice.
    chat.noteRoomConversation();
    use(chat);
    expect(chat.controller.view().mode).toBe("speak");
    use(card);
    chat.noteRoomConversation();
    expect([card.controller.view().mode, chat.controller.view().mode]).toEqual(["ptt", "ptt"]);
    expect([card.controller.view().notice, chat.controller.view().notice]).toEqual([ROOM_NOTICE, null]);
    card.el.remove();
    chat.el.remove();
  });

  it("counts one answer in one box and the next in another", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { make } = page();
    const chat = make("chat", "speak", false);
    const card = make("card", "speak", true);
    await Promise.all([card.controller.init(), chat.controller.init()]);
    use(card);
    card.noteRoomConversation();
    card.destroy();
    card.el.remove();
    use(chat);
    chat.noteRoomConversation();
    expect([chat.controller.view().mode, chat.controller.view().notice]).toEqual(["ptt", ROOM_NOTICE]);
    chat.el.remove();
  });

  it("lets no other hear while the one used last is only hidden", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { starts, make } = page();
    const chat = make("chat", "speak", false);
    await vi.waitFor(() => expect(starts).toEqual(["chat on"]));
    const card = make("card", "speak", true);
    const panel = document.createElement("aside");
    document.body.append(panel);
    panel.append(card.el);
    await card.controller.init();
    use(card);
    await vi.waitFor(() => expect(starts).toHaveLength(3));
    panel.hidden = true;
    voiceMoved();
    await vi.waitFor(() => expect(starts.filter((s) => s === "card off")).toHaveLength(1));
    await flush();
    expect(starts.filter((s) => s === "chat on")).toHaveLength(1);
    // Gone from the page, it leaves the voice to the chat.
    panel.remove();
    voiceMoved();
    await vi.waitFor(() => expect(starts.filter((s) => s === "chat on")).toHaveLength(2));
    chat.el.remove();
  });

  it("stops hearing in one that is hidden, and hears there again once it is shown", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { starts, make } = page();
    const card = make("card", "speak", true);
    const panel = document.createElement("aside");
    document.body.append(panel);
    panel.append(card.el);
    await card.controller.init();
    use(card);
    await vi.waitFor(() => expect(starts).toEqual(["card on"]));
    panel.hidden = true;
    voiceMoved();
    await vi.waitFor(() => expect(starts).toEqual(["card on", "card off"]));
    panel.hidden = false;
    voiceMoved();
    await vi.waitFor(() => expect(starts).toEqual(["card on", "card off", "card on"]));
    panel.remove();
  });

  it("sends the talk key to the one used last, never to both", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { starts, make } = page();
    const chat = make("chat", "ptt", false);
    const card = make("card", "ptt", true);
    await Promise.all([chat.controller.init(), card.controller.init()]);
    const press = (type: string) => document.body.dispatchEvent(new KeyboardEvent(type, { key: "Fn", code: "Fn", bubbles: true }));
    press("keydown");
    await vi.waitFor(() => expect(starts).toEqual(["chat on"]));
    press("keyup");
    await vi.waitFor(() => expect(starts).toEqual(["chat on", "chat off"]));
    use(card);
    press("keydown");
    await vi.waitFor(() => expect(starts).toEqual(["chat on", "chat off", "card on"]));
    press("keyup");
    await vi.waitFor(() => expect(starts).toHaveLength(4));
    chat.el.remove();
    card.el.remove();
  });

  it("closes the mic in every box while a voice note records, and says why, then listens again", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { starts, make } = page();
    const chat = make("chat", "speak", false);
    await vi.waitFor(() => expect(starts).toEqual(["chat on"]));
    const card = make("card", "speak", true);
    await card.controller.init();
    try {
      noteHasMic(true);
      await vi.waitFor(() => expect(starts).toEqual(["chat on", "chat off"]));
      // Pressing the microphone in a card's box is a use of it, which would open the mic there.
      use(card);
      await flush();
      expect(starts).toEqual(["chat on", "chat off"]);
      expect(card.el.querySelector(".vc-listen")!.textContent).toContain("Paused while a voice note records");
    } finally {
      noteHasMic(false);
    }
    await vi.waitFor(() => expect(starts).toEqual(["chat on", "chat off", "card on"]));
    expect(card.controller.view().mode).toBe("speak");
    chat.el.remove();
    card.el.remove();
  });
});

describe("a voice note beside a box in use", () => {
  /** Speak hears a sentence, a note takes the mic at `when`, and gives it back; then a minute passes. */
  const sentAfterNote = async (when: "counting" | "transcribing" | "never", words = "Ship the memo to everyone today.", after = "") => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { vc, sent, box, emit } = await mount();
      const hear = () => {
        emit({ type: "speaking", speaking: false });
        emit({ type: "partial", text: words });
        emit({ type: "speech-end" });
      };
      emit({ type: "speaking", speaking: true });
      if (when !== "transcribing") hear();
      if (when !== "never") noteHasMic(true);
      if (when === "transcribing") hear();
      await flush();
      noteHasMic(false);
      if (after) {
        emit({ type: "speaking", speaking: true });
        emit({ type: "speaking", speaking: false });
        emit({ type: "partial", text: after });
        emit({ type: "speech-end" });
      }
      for (let i = 0; i < 60; i++) {
        vi.setSystemTime(Date.now() + 1000);
        vc.controller.tick();
        await flush();
      }
      return { sent, box: box() };
    } finally {
      noteHasMic(false);
      vi.useRealTimers();
    }
  };
  it("holds what was said before it, though its countdown ran", async () => {
    expect((await sentAfterNote("never")).sent).toEqual(["Ship the memo to everyone today."]);
    expect(await sentAfterNote("counting")).toEqual({ sent: [], box: "Ship the memo to everyone today." });
  });
  it("holds words still being transcribed as it starts, a spoken send it too", async () => {
    expect(await sentAfterNote("transcribing")).toEqual({ sent: [], box: "Ship the memo to everyone today." });
    expect((await sentAfterNote("transcribing", "Ship the memo to everyone today. Send it.")).sent).toEqual([]);
  });

  it("holds a draft typed since an earlier note, though nothing was said between them", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { vc, sent, emit } = await mount();
      noteHasMic(true);
      noteHasMic(false);
      vc.controller.typed("First.");
      vc.controller.sendNow();
      await flush();
      vc.controller.typed("Ship the memo to everyone today.");
      noteHasMic(true);
      noteHasMic(false);
      emit({ type: "speaking", speaking: true });
      emit({ type: "speaking", speaking: false });
      emit({ type: "speech-end" });
      for (let i = 0; i < 40; i++) {
        vi.setSystemTime(Date.now() + 1000);
        vc.controller.tick();
        await flush();
      }
      expect(sent).toEqual(["First."]);
    } finally {
      noteHasMic(false);
      vi.useRealTimers();
    }
  });

  /** A box on screen in `mode`, with what a voice note does to it and a minute of quiet. */
  const beside = async (mode = "speak", send?: () => Promise<void>) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    const { vc, sent, emit, box } = await mount(mode, undefined, send);
    return {
      vc, sent, emit, box,
      say: (...events: ("on" | "off" | "end" | string)[]) => {
        for (const e of events) {
          if (e === "on" || e === "off") emit({ type: "speaking", speaking: e === "on" });
          else if (e === "end") emit({ type: "speech-end" });
          else emit({ type: "partial", text: e });
        }
      },
      /** A reply is about to be read aloud: the mic closes, and its last words come. */
      prepare: async () => {
        const ready = vc.controller.prepareAutomaticReply();
        await flush();
        emit({ type: "final", text: "" });
        await ready;
      },
      record: async () => {
        noteHasMic(true);
        await flush();
        noteHasMic(false);
        await flush();
      },
      insert: (words: string) => {
        const text = vc.el.querySelector<TextBox>(".vc-text")!;
        text.value = [text.value, words].filter(Boolean).join(" ");
        text.dispatchEvent(new Event("input"));
        vc.controller.waitForSend();
      },
      quiet: async () => {
        for (let i = 0; i < 60; i++) {
          vi.setSystemTime(Date.now() + 1000);
          vc.controller.tick();
          await flush();
        }
      },
    };
  };
  const NOTE = "lib-1 Please ship the release.";
  const DRAFT = "Ship the memo to everyone today.";
  afterEach(() => {
    noteHasMic(false);
    vi.useRealTimers();
  });

  it.each(["playing", "being prepared"])("isn't sent when a reply that was %s ends, though a countdown ran before it", async (reply) => {
    const { vc, sent, say, prepare, record, insert, quiet, box } = await beside();
    say("on", "off", DRAFT, "end");
    if (reply === "playing") vc.controller.setPlayback(true);
    else await prepare();
    await record();
    insert(NOTE);
    if (reply === "playing") vc.controller.setPlayback(false);
    else vc.controller.releaseAutomaticReply();
    await quiet();
    expect(sent).toEqual([]);
    expect(box()).toBe(`${DRAFT} ${NOTE}`);
  });

  it.each(["playing", "being prepared"])("a countdown starts over when a reply that was %s ends, with no note", async (reply) => {
    const { vc, sent, say, prepare, quiet } = await beside();
    say("on", "off", DRAFT, "end");
    if (reply === "playing") vc.controller.setPlayback(true);
    else await prepare();
    if (reply === "playing") vc.controller.setPlayback(false);
    else vc.controller.releaseAutomaticReply();
    await quiet();
    expect(sent).toEqual([DRAFT]);
  });

  it("sent during a reply, leaves what is typed next to wait for Send", async () => {
    const { vc, sent, say, insert, quiet } = await beside();
    say("on", "off", DRAFT, "end");
    vc.controller.setPlayback(true);
    insert(NOTE);
    vc.controller.sendNow();
    await flush();
    vc.controller.typed("Not finished with this one yet.");
    vc.controller.setPlayback(false);
    await quiet();
    expect(sent).toEqual([`${DRAFT} ${NOTE}`]);
  });

  it("isn't needed for words handed back during a reply to wait for Send", async () => {
    const { vc, sent, say, quiet } = await beside();
    say("on", "off", DRAFT, "end");
    vc.controller.setPlayback(true);
    vc.controller.handBack("Please ship the release.");
    vc.controller.setPlayback(false);
    await quiet();
    expect(sent).toEqual([]);
  });

  it("isn't sent by words heard as the mic closes for it, or after their own end", async () => {
    const closing = await beside();
    noteHasMic(true);
    closing.say("on", "off", DRAFT, "end");
    noteHasMic(false);
    await closing.quiet();
    expect(closing.sent).toEqual([]);
    const after = await beside();
    after.say("on", "off", "end");
    after.insert(NOTE);
    after.say(DRAFT, "end");
    await after.quiet();
    expect(after.sent).toEqual([]);
  });

  it("isn't sent when a reply that began after it ends", async () => {
    const { vc, sent, say, insert, quiet } = await beside();
    say("on", "off", DRAFT, "end");
    vc.controller.setPlayback(true);
    insert(NOTE);
    vc.controller.setPlayback(false);
    await quiet();
    expect(sent).toEqual([]);
  });

  it("isn't sent by a sentence said before its words came, heard after them", async () => {
    for (const late of ["Then tell Ana it is ready.", "Then tell Ana it is ready. Send it."]) {
      const { sent, say, record, insert, quiet, box } = await beside();
      await record();
      say("on", "off");
      insert(NOTE);
      say(late, "end");
      await quiet();
      expect(sent, late).toEqual([]);
      expect(box()).toBe(`${NOTE} ${late}`);
    }
  });

  it("isn't sent by such a sentence when a cough follows it, or when it runs on past the note's words", async () => {
    const cough = await beside();
    await cough.record();
    cough.say("on", "off");
    cough.insert(NOTE);
    cough.say("on", "off", "Then tell Ana it is ready.", "end", "end");
    await cough.quiet();
    expect(cough.sent).toEqual([]);
    const long = await beside();
    await long.record();
    long.say("on");
    long.insert(NOTE);
    // Cut at 8 s, mid-sentence.
    long.say("Then tell Ana it is ready", "end", "off", "and thank her for it.", "end");
    await long.quiet();
    expect(long.sent).toEqual([]);
  });

  it("goes with a sentence begun after its words came, though an earlier one was heard late", async () => {
    const { sent, say, record, insert, quiet } = await beside();
    await record();
    say("on", "off");
    insert(NOTE);
    say("on", "Then tell Ana it is ready.", "end", "off", "And thank her for it.", "end");
    await quiet();
    expect(sent).toEqual([`${NOTE} Then tell Ana it is ready. And thank her for it.`]);
  });

  it.each(["while the key is held", "as it is let go"])("isn't sent by a push to talk begun before its words came %s", async (when) => {
    const { vc, sent, say, emit, insert, quiet } = await beside("ptt");
    vc.controller.pttDown();
    await flush();
    say("on", "off");
    if (when === "while the key is held") insert(NOTE);
    say("Then tell Ana it is ready.", "end");
    vc.controller.pttUp();
    if (when !== "while the key is held") insert(NOTE);
    emit({ type: "final", text: "" });
    await quiet();
    expect(sent).toEqual([]);
    // The next one, begun with the note's words in the box, sends them.
    vc.controller.pttDown();
    await flush();
    say("on", "off", "And thank her for it.", "end");
    vi.setSystemTime(Date.now() + 1000);
    vc.controller.pttUp();
    emit({ type: "final", text: "" });
    await quiet();
    expect(sent).toHaveLength(1);
  });

  it.each(["on its words", "before anything is said"])("isn't sent by a push to talk that goes on past its words, which came %s", async (when) => {
    const { vc, sent, say, emit, insert, quiet, box } = await beside("ptt");
    const hold = async (...said: string[]) => {
      vc.controller.pttDown();
      await flush();
      say(...said);
      vi.setSystemTime(Date.now() + 1000);
    };
    const letGo = async () => {
      vc.controller.pttUp();
      emit({ type: "final", text: "" });
      await quiet();
    };
    const first = when === "on its words" ? ["on", "off", "Then tell Ana it is ready.", "end"] : [];
    await hold(...first);
    insert(NOTE);
    say("on", "off", "And thank her for it.", "end");
    await letGo();
    expect(sent).toEqual([]);
    const draft = box();
    // One that says nothing leaves it too; one begun with the note's words there sends them.
    await hold();
    await letGo();
    expect(sent).toEqual([]);
    await hold("on", "off", "Copy Sam on it as well.", "end");
    await letGo();
    expect(sent).toEqual([`${draft} Copy Sam on it as well.`]);
  });

  it.each(["one word said in the hold its words came in", "words from the hold before, heard late"])("isn't sent by a silent push to talk after %s", async (when) => {
    const { vc, sent, say, emit, insert, quiet } = await beside("ptt");
    const down = async () => {
      vc.controller.pttDown();
      await flush();
    };
    await down();
    if (when.startsWith("one word")) {
      insert(NOTE);
      say("on", "off", "Thanks.", "end");
      vc.controller.pttUp();
      emit({ type: "final", text: "" });
      await quiet();
      await down();
    } else {
      say("on", "off");
      vc.controller.pttUp();
      insert(NOTE);
      await down();
      say("Then tell Ana it is ready.", "end");
      emit({ type: "final", text: "" });
      await flush();
    }
    vi.setSystemTime(Date.now() + 1000);
    vc.controller.pttUp();
    await flush();
    emit({ type: "final", text: "" });
    await quiet();
    expect(sent).toEqual([]);
  });

  it("isn't sent by a Send that was waiting for the message before it, which goes if the words aren't there yet", async () => {
    for (const came of [true, false]) {
      const went: (() => void)[] = [];
      const { vc, sent, record, insert, quiet, box } = await beside("send", () => new Promise((done) => void went.push(done)));
      const type = (words: string) => {
        const text = vc.el.querySelector<TextBox>(".vc-text")!;
        text.value = words;
        text.dispatchEvent(new Event("input"));
      };
      type("First.");
      vc.controller.sendNow();
      type("Second.");
      vc.controller.sendNow();
      await record();
      if (came) insert(NOTE);
      went[0]();
      await quiet();
      expect(sent).toEqual(came ? ["First."] : ["First.", "Second."]);
      expect(box()).toBe(came ? `Second. ${NOTE}` : "");
    }
  });

  it("sends on a pause again once more is said after it", async () => {
    const { sent } = await sentAfterNote("transcribing", undefined, "Then tell Ana it is ready.");
    expect(sent).toEqual(["Ship the memo to everyone today. Then tell Ana it is ready."]);
  });

  it("keeps the Push to talk button from opening the mic, and says why, until it is over", async () => {
    let starts = 0;
    const { vc } = await mount("ptt", async () => (starts++, "Mic"));
    const ptt = vc.el.querySelector<HTMLButtonElement>('.vc-modes button[data-mode="ptt"]')!;
    const press = () => ptt.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0 }));
    try {
      noteHasMic(true);
      press();
      await flush();
      expect(starts).toBe(0);
      expect(vc.el.querySelector(".vc-state")!.textContent).toBe("Paused while a voice note records");
    } finally {
      noteHasMic(false);
    }
    expect(vc.el.querySelector(".vc-state")!.textContent).toBe("Fn to talk");
    press();
    await flush();
    expect(starts).toBe(1);
  });
});

describe("words that wait for Send", () => {
  const sentAfterNoise = async (wait: boolean) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { vc, sent, emit } = await mount();
      vc.controller.typed("Ship the memo to everyone today.");
      if (wait) vc.controller.waitForSend();
      // A door shuts: a speech end with no words.
      emit({ type: "speaking", speaking: true });
      emit({ type: "speaking", speaking: false });
      emit({ type: "speech-end" });
      for (let i = 0; i < 40; i++) {
        vi.setSystemTime(Date.now() + 1000);
        vc.controller.tick();
        await flush();
      }
      return sent;
    } finally {
      vi.useRealTimers();
    }
  };
  it("aren't sent by a noise in Speak, as typed ones are", async () => {
    expect(await sentAfterNoise(false)).toEqual(["Ship the memo to everyone today."]);
    expect(await sentAfterNoise(true)).toEqual([]);
  });
});
