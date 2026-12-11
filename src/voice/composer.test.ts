// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { VoiceBackend, VoiceEvent } from "./backend";
import { createVoiceComposer } from "./composer";

const flush = () => new Promise((r) => setTimeout(r, 0));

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

async function mount() {
  let emit: (e: VoiceEvent) => void = () => {};
  const backend: VoiceBackend = {
    status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
    prepare: async () => {},
    start: async () => "MacBook Microphone",
    stop: async () => "",
    openSettings: async () => {},
    onEvent: async (cb) => ((emit = cb), () => {}),
  };
  const prefs = { get: (k: string) => (k === "yoke.voice.mode" ? "speak" : null), set: () => {} };
  const sent: string[] = [];
  const vc = createVoiceComposer({ send: (t) => void sent.push(t), backend, prefs });
  document.body.append(vc.el);
  await vc.controller.init();
  await flush();
  return { vc, sent, emit: (e: VoiceEvent) => emit(e), box: () => vc.el.querySelector("textarea")!.value };
}

describe("Speak mode composer (yoke-07q)", () => {
  it("shows the words while they are still being spoken, before any pause", async () => {
    const { box, emit } = await mount();
    for (const e of unbrokenSpeech) emit(e);
    expect(box()).toBe("I should be able to just talk to it. Here it is.");
  });

  it("replaces the live words with the committed ones at the pause, without doubling", async () => {
    const { vc, box, emit } = await mount();
    emit({ type: "partial", text: "First thing." });
    for (const e of unbrokenSpeech) emit(e);
    expect(box()).toBe("First thing. I should be able to just talk to it. Here it is.");
    emit({ type: "speaking", speaking: false });
    emit({ type: "partial", text: "I should be able to just talk to it, here it is." });
    emit({ type: "speech-end" });
    expect(box()).toBe("First thing. I should be able to just talk to it, here it is.");
    expect(vc.controller.view().draft).toBe(box());
  });

  it("typing over live words keeps the edit and doesn't add the segment's words again", async () => {
    const { vc, box, emit } = await mount();
    for (const e of unbrokenSpeech) emit(e);
    const text = vc.el.querySelector("textarea")!;
    text.value = "I should be able to just talk to it!";
    text.dispatchEvent(new Event("input"));
    emit({ type: "interim", text: "I should be able to just talk to it. Here it is. Yes" });
    emit({ type: "partial", text: "I should be able to just talk to it. Here it is. Yes." });
    emit({ type: "speech-end" });
    emit({ type: "partial", text: "Next one." });
    expect(box()).toBe("I should be able to just talk to it! Next one.");
  });

  it("Send sends the words on screen, live ones included, once", async () => {
    const { vc, sent, box, emit } = await mount();
    emit({ type: "partial", text: "First thing." });
    for (const e of unbrokenSpeech) emit(e);
    vc.controller.sendNow();
    await flush();
    emit({ type: "partial", text: "I should be able to just talk to it. Here it is." });
    emit({ type: "speech-end" });
    expect(sent).toEqual(["First thing. I should be able to just talk to it. Here it is."]);
    expect(box()).toBe("");
  });

  it("clears live words when the mic stops with no segment left to commit", async () => {
    const { box, emit } = await mount();
    emit({ type: "interim", text: "Hmm" });
    emit({ type: "final", text: "" });
    expect(box()).toBe("");
  });

  it("drops live words the pause decodes to nothing", async () => {
    const { box, emit } = await mount();
    emit({ type: "interim", text: "Hmm" });
    emit({ type: "speech-end" });
    expect(box()).toBe("");
  });
});
