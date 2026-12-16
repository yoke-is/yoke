// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createPlayer, NOTICES, type PlayerState } from "./player";
import { readAloudOffered, type MeterReply, type SpeakHandlers, type Speaker, type SpeechMeter, type Utterance } from "./speaker";

/** A Speaker that records what it was asked and lets the test say when a paragraph ends. */
function fakeSpeaker() {
  const spoken: Utterance[] = [];
  let on: SpeakHandlers | null = null;
  const speaker: Speaker & { spoken: Utterance[]; stops: number; word(start: number, len: number): void; finish(): void; fail(m: string): void; live(): boolean } = {
    id: "fake",
    billing: "credits",
    spoken,
    stops: 0,
    speak(u, handlers) {
      spoken.push(u);
      on = handlers;
    },
    stop() {
      speaker.stops++;
      on = null;
    },
    word: (start, len) => on?.word(start, len),
    finish: () => on?.done(),
    fail: (m) => on?.error(m),
    live: () => on !== null,
  };
  return speaker;
}

function fakeMeter(reply: MeterReply = { ok: true }) {
  const asked: { speaker: string; operation: string; chars: number; reply: string }[] = [];
  const meter: SpeechMeter & { asked: typeof asked } = {
    asked,
    authorize: async (req) => (asked.push(req), reply),
  };
  return meter;
}

function reply(html: string): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = html;
  return el;
}

const THREE = reply("<p>First one.</p><p>Second one.</p><ul><li>Third</li></ul>");
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("player", () => {
  it("charges once for the whole reply, then plays its paragraphs in order", async () => {
    const speaker = fakeSpeaker();
    const meter = fakeMeter();
    const player = createPlayer({ speaker, meter });
    await player.play("a", THREE);
    expect(meter.asked).toEqual([{ speaker: "fake", operation: "read_reply", chars: "First one.Second one.Third".length, reply: "a" }]);
    expect(speaker.spoken.map((u) => u.text)).toEqual(["First one."]);
    expect(player.state).toMatchObject({ key: "a", status: "playing", paragraph: 0, word: null });
    speaker.finish();
    expect(speaker.spoken.map((u) => u.text)).toEqual(["First one.", "Second one."]);
    expect(player.state.paragraph).toBe(1);
    speaker.finish();
    speaker.finish();
    expect(speaker.spoken.map((u) => u.text)).toEqual(["First one.", "Second one.", "Third"]);
    expect(meter.asked).toHaveLength(1);
    expect(player.state).toMatchObject({ key: null, status: "idle" });
  });

  it("passes voice, rate and the reply key to the speaker", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    await player.play("a", THREE, { voice: () => ({ voice: "com.apple.voice.Samantha", rate: 1.5 }) });
    expect(speaker.spoken[0]).toEqual({ text: "First one.", voice: "com.apple.voice.Samantha", rate: 1.5, reply: "a", last: false });
    await player.play("b", THREE);
    expect(speaker.spoken[1]).toEqual({ text: "First one.", voice: null, rate: 1, reply: "b", last: false });
  });

  it("reads the voice before each paragraph, so a change applies from the next one", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    let chosen = { voice: "sam" as string | null, rate: 1 };
    await player.play("a", THREE, { voice: () => chosen });
    chosen = { voice: "dan", rate: 2 };
    speaker.finish();
    expect(speaker.spoken.map((u) => [u.voice, u.rate])).toEqual([["sam", 1], ["dan", 2]]);
  });

  it("marks only the reply's final paragraph as last", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    await player.play("a", THREE);
    speaker.finish();
    speaker.finish();
    expect(speaker.spoken.map((u) => u.last)).toEqual([false, false, true]);
    await player.play("b", reply("<p>Only one.</p>"));
    expect(speaker.spoken.at(-1)).toMatchObject({ text: "Only one.", last: true });
  });

  it("reports the word being spoken, with its paragraph", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    const seen: PlayerState[] = [];
    player.subscribe((s) => seen.push(s));
    await player.play("a", THREE);
    speaker.word(6, 3);
    expect(player.state.word).toEqual({ start: 6, len: 3 });
    speaker.finish();
    expect(player.state).toMatchObject({ paragraph: 1, word: null });
    expect(player.state.paragraphs[1].text).toBe("Second one.");
    expect(seen.some((s) => s.word?.start === 6)).toBe(true);
  });

  it("stop ends the reading and later events from it change nothing", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    // Keep the paragraph's handlers so its events can arrive after the stop, as a late
    // event from the engine would.
    let handlers: SpeakHandlers | null = null;
    const speak = speaker.speak;
    speaker.speak = (u, h) => ((handlers = h), speak(u, h));
    await player.play("a", THREE);
    player.stop();
    expect(speaker.stops).toBe(1);
    expect(player.state).toMatchObject({ key: null, status: "idle" });
    handlers!.word(0, 5);
    handlers!.done();
    expect(speaker.spoken).toHaveLength(1);
    expect(player.state).toMatchObject({ key: null, status: "idle", word: null });
  });

  it("marks a reading ended by stop, but not one that finished or a stop while idle", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    player.stop();
    expect(player.state.stopped).toBeUndefined();
    await player.play("a", reply("<p>Only one.</p>"));
    speaker.finish();
    expect(player.state).toMatchObject({ status: "idle" });
    expect(player.state.stopped).toBeUndefined();
    await player.play("a", THREE);
    player.stop();
    expect(player.state.stopped).toBe(true);
  });

  it("ignores a stale paragraph's events after switching replies", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    let first: SpeakHandlers | null = null;
    const speak = speaker.speak;
    speaker.speak = (u, h) => ((first ??= h), speak(u, h));
    await player.play("a", THREE);
    await player.play("b", reply("<p>Other reply.</p>"));
    expect(speaker.stops).toBe(1);
    expect(player.state).toMatchObject({ key: "b", status: "playing", paragraph: 0 });
    first!.word(0, 5);
    first!.done();
    expect(player.state).toMatchObject({ key: "b", paragraph: 0, word: null });
    expect(speaker.spoken.map((u) => u.text)).toEqual(["First one.", "Other reply."]);
  });

  it("a newer play wins while an older one is still being charged", async () => {
    const speaker = fakeSpeaker();
    let release!: (r: MeterReply) => void;
    const meter: SpeechMeter = { authorize: (req) => (req.reply === "a" ? new Promise((r) => (release = r)) : Promise.resolve({ ok: true })) };
    const player = createPlayer({ speaker, meter });
    const a = player.play("a", THREE);
    await player.play("b", reply("<p>Other reply.</p>"));
    release({ ok: true });
    await a;
    expect(speaker.spoken.map((u) => u.text)).toEqual(["Other reply."]);
    expect(player.state.key).toBe("b");
  });

  it("a repeated done for one paragraph advances only once", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    let first: SpeakHandlers | null = null;
    const speak = speaker.speak;
    speaker.speak = (u, h) => ((first ??= h), speak(u, h));
    await player.play("a", THREE);
    first!.done();
    first!.done();
    expect(speaker.spoken.map((u) => u.text)).toEqual(["First one.", "Second one."]);
    expect(player.state.paragraph).toBe(1);
  });

  it("an older reply's late refusal doesn't replace the newer reading", async () => {
    const speaker = fakeSpeaker();
    let release!: (r: MeterReply) => void;
    const meter: SpeechMeter = { authorize: (req) => (req.reply === "a" ? new Promise((r) => (release = r)) : Promise.resolve({ ok: true })) };
    const player = createPlayer({ speaker, meter });
    const a = player.play("a", THREE);
    await player.play("b", reply("<p>Other reply.</p>"));
    release({ ok: false, reason: "no_credits" });
    await a;
    expect(player.state).toMatchObject({ key: "b", status: "playing", notice: null });
  });

  it("shows the speaker's error and stops", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    await player.play("a", THREE);
    speaker.fail("The voice isn't installed.");
    expect(player.state).toMatchObject({ key: "a", status: "error", notice: NOTICES.failed });
    expect(speaker.spoken).toHaveLength(1);
  });

  it("a speaker that throws ends in the error state", async () => {
    const speaker = fakeSpeaker();
    speaker.speak = () => {
      throw new Error("boom");
    };
    const player = createPlayer({ speaker, meter: fakeMeter() });
    await player.play("a", THREE);
    expect(player.state).toMatchObject({ key: "a", status: "error", notice: NOTICES.failed });
  });

  it.each([
    ["no_credits", NOTICES.no_credits],
    ["ai_off", NOTICES.ai_off],
    ["unavailable", NOTICES.unavailable],
    ["too_long", NOTICES.too_long],
  ] as const)("a meter refusing with %s shows its notice and never speaks", async (reason, notice) => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter({ ok: false, reason }) });
    await player.play("a", THREE);
    expect(speaker.spoken).toEqual([]);
    expect(player.state).toMatchObject({ key: "a", status: "refused", notice });
  });

  it("a charge refused while everything is stopped says what Resume allows", async () => {
    const speaker = fakeSpeaker();
    const notice = "Everything is stopped. Resume to read a reply aloud.";
    const player = createPlayer({ speaker, meter: fakeMeter({ ok: false, reason: "stopped", notice }) });
    await player.play("a", THREE);
    expect(speaker.spoken).toEqual([]);
    expect(player.state).toMatchObject({ key: "a", status: "refused", notice });
  });

  it("a meter that throws reads as unavailable", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: { authorize: () => Promise.reject(new Error("offline")) } });
    await player.play("a", THREE);
    expect(speaker.spoken).toEqual([]);
    expect(player.state).toMatchObject({ status: "refused", notice: NOTICES.unavailable });
  });

  it("an empty reply neither charges nor speaks", async () => {
    const speaker = fakeSpeaker();
    const meter = fakeMeter();
    const player = createPlayer({ speaker, meter });
    await player.play("a", reply("<p> </p>"));
    expect(meter.asked).toEqual([]);
    expect(speaker.spoken).toEqual([]);
    expect(player.state.status).toBe("idle");
  });

  it("Escape stops a reading", async () => {
    const speaker = fakeSpeaker();
    const player = createPlayer({ speaker, meter: fakeMeter() });
    const off = player.bindKeys(document);
    await player.play("a", THREE);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(player.state.status).toBe("idle");
    expect(speaker.stops).toBe(1);
    // With nothing playing, Escape leaves the speaker alone.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(speaker.stops).toBe(1);
    // An Escape something else already handled (a dialog closing) leaves the reading going.
    await player.play("a", THREE);
    const handled = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    handled.preventDefault();
    document.dispatchEvent(handled);
    expect(player.state.status).toBe("playing");
    off();
  });

  it("Escape leaves a refusal's notice alone", async () => {
    const player = createPlayer({ speaker: fakeSpeaker(), meter: fakeMeter({ ok: false, reason: "no_credits" }) });
    const off = player.bindKeys(document);
    await player.play("a", THREE);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(player.state).toMatchObject({ status: "refused", notice: NOTICES.no_credits });
    off();
  });

  it("subscribers hear each change until they unsubscribe", async () => {
    const player = createPlayer({ speaker: fakeSpeaker(), meter: fakeMeter() });
    const fn = vi.fn();
    const off = player.subscribe(fn);
    await player.play("a", THREE);
    const n = fn.mock.calls.length;
    expect(n).toBeGreaterThan(0);
    off();
    player.stop();
    expect(fn).toHaveBeenCalledTimes(n);
    await flush();
  });
});

describe("readAloudOffered", () => {
  const s = { active: true, balance_units: 1, units_per_credit: 1, problem: null };

  it("is off only when AI Enabled is known to be off", () => {
    expect(readAloudOffered({ ...s, enabled: false })).toBe(false);
    expect(readAloudOffered({ ...s, enabled: true })).toBe(true);
    expect(readAloudOffered({ ...s, enabled: true, active: false, balance_units: 0 })).toBe(true);
  });

  it("offers Listen while the status is unknown or unreadable; the charge decides", () => {
    expect(readAloudOffered(undefined)).toBe(true);
    expect(readAloudOffered(null)).toBe(true);
  });
});

it("mutes the current reply without another charge and keeps word progress", async () => {
  const speaker = fakeSpeaker(), meter = fakeMeter();
  const player = createPlayer({ speaker, meter });
  await player.play("a", THREE);
  speaker.word(6, 3);
  player.setMuted(true);
  expect(speaker.spoken.at(-1)).toMatchObject({ text: "one.", muted: true });
  speaker.word(0, 3);
  expect(player.state.word).toEqual({ start: 6, len: 3 });
  expect(meter.asked).toHaveLength(1);
  speaker.finish();
  expect(speaker.spoken.at(-1)).toMatchObject({ text: "Second one.", muted: true });
  player.setMuted(false);
  expect(speaker.spoken.at(-1)?.muted ?? false).toBe(false);
  expect(meter.asked).toHaveLength(1);
  player.stop();
});

it("keeps the last word offset across rapid Mac mute reversals", async () => {
  const speaker = fakeSpeaker(), meter = fakeMeter();
  const player = createPlayer({ speaker, meter });
  await player.play("a", reply("<p>First second third.</p>"));
  speaker.word(6, 6);
  player.setMuted(true);
  player.setMuted(false);
  expect(speaker.spoken.map(u => u.text)).toEqual(["First second third.", "second third.", "second third."]);
  expect(meter.asked).toHaveLength(1);
});

it('keeps measured levels before mute gain and ignores old utterances without charging again', async () => {
  const callbacks: SpeakHandlers[] = [];
  const speaker: Speaker = { id: 'pcm', billing: 'credits', waitsForStart: true, speak: (_u, on) => { callbacks.push(on); }, stop: () => {} };
  const meter = fakeMeter(), player = createPlayer({ speaker, meter });
  await player.play('measured', reply('<p>One paragraph.</p><p>Another paragraph.</p>'));
  callbacks[0].started?.();
  callbacks[0].level?.(.25); expect(player.state).toMatchObject({ level: { sequence: 1, value: .25 } });
  player.setMuted(true); callbacks[0].level?.(.9);
  expect(player.state).toMatchObject({ muted: true, level: { value: .25 } });
  callbacks[1].level?.(.4); expect(player.state).toMatchObject({ level: { sequence: 2, value: .4 } });
  callbacks[1].done(); callbacks[1].level?.(.9);
  expect(player.state).toMatchObject({ status: 'playing', paragraph: 1, level: { sequence: 2, value: .4 } });
  callbacks[2].started?.();
  callbacks[2].level?.(.6); expect(player.state).toMatchObject({ level: { sequence: 3, value: .6 } });
  expect(meter.asked).toHaveLength(1);
  player.stop(); callbacks[2].level?.(.8); expect(player.state.status).toBe('idle'); expect(player.state.level).toBeUndefined();
});
