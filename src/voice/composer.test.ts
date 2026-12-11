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

async function mount(failSend = false) {
  const sent: string[] = [];
  const send = (t: string) => (failSend ? Promise.reject(new Error("offline")) : void sent.push(t));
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
  const vc = createVoiceComposer({ send, backend, prefs });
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

  it("typing over live words keeps the edit and adds only the words spoken after it", async () => {
    const { vc, box, emit } = await mount();
    for (const e of unbrokenSpeech) emit(e);
    const text = vc.el.querySelector("textarea")!;
    text.value = "I should be able to just talk to it!";
    text.dispatchEvent(new Event("input"));
    emit({ type: "interim", text: "I should be able to just talk to it. Here it is. Yes" });
    emit({ type: "partial", text: "I should be able to just talk to it. Here it is. Yes." });
    emit({ type: "speech-end" });
    emit({ type: "partial", text: "Next one." });
    expect(box()).toBe("I should be able to just talk to it! Yes. Next one.");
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

  it("Send mid-sentence sends the words on screen, and the rest of the sentence follows", async () => {
    const { vc, sent, box, emit } = await mount();
    for (const e of unbrokenSpeech) emit(e);
    vc.controller.sendNow();
    await flush();
    emit({ type: "interim", text: "I should be able to just talk to it. Here it is. And then" });
    expect(box()).toBe("And then");
    emit({ type: "partial", text: "I should be able to just talk to it. Here it is. And then more." });
    expect(sent).toEqual(["I should be able to just talk to it. Here it is."]);
    expect(box()).toBe("And then more.");
  });

  it("a failed send hands back the live words, and the segment adds only what follows", async () => {
    const { vc, box, emit } = await mount(true);
    for (const e of unbrokenSpeech) emit(e);
    vc.controller.sendNow();
    await flush();
    emit({ type: "partial", text: "I should be able to just talk to it. Here it is. Done." });
    expect(box()).toBe("I should be able to just talk to it. Here it is. Done.");
  });

  it("words a failed send handed back don't auto-send when their own segment closes", async () => {
    const { vc, sent, emit } = await mount(true);
    for (const e of unbrokenSpeech) emit(e);
    vc.controller.sendNow();
    await flush();
    emit({ type: "speaking", speaking: false });
    emit({ type: "partial", text: "I should be able to just talk to it. Here it is." });
    emit({ type: "speech-end" });
    expect(vc.controller.view().countdown).toBeNull();
    expect(sent).toEqual([]);
  });

  it("a word cut off when the user typed is completed, not left as a fragment", async () => {
    const { vc, box, emit } = await mount();
    emit({ type: "interim", text: "I should be able to ta" });
    const text = vc.el.querySelector("textarea")!;
    text.dispatchEvent(new Event("input"));
    emit({ type: "partial", text: "I should be able to talk to it." });
    expect(box()).toBe("I should be able to talk to it.");
  });

  it("noise after typing leaves the hint and the countdown alone", async () => {
    const { vc, emit } = await mount();
    const text = vc.el.querySelector("textarea")!;
    text.value = "Ship the memo";
    text.dispatchEvent(new Event("input"));
    emit({ type: "partial", text: " " });
    emit({ type: "speech-end" });
    expect(vc.controller.view().countdown).toBeNull();
    expect(vc.controller.view().pauseWontSend).toBe(true);
  });

  it("a taken segment that decodes to nothing ends at its speech-end", async () => {
    const { vc, box, emit } = await mount();
    emit({ type: "interim", text: "Hmm okay" });
    vc.controller.sendNow();
    await flush();
    emit({ type: "speech-end" });
    emit({ type: "partial", text: "Hmm okay, new thought." });
    expect(box()).toBe("Hmm okay, new thought.");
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
