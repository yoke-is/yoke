import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTalk, ENDS_MAX, PAUSE_MS, TAP_MS, type Heard } from "./talk";

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

function make(over: { start?: () => Promise<void> } = {}) {
  let on: (h: Heard) => void = () => {};
  let heard = "";
  let read: (() => void) | null = null;
  const log: string[] = [];
  const sent: string[] = [];
  const kept: string[] = [];
  const at = { place: "p1" };
  const used = vi.fn();
  const voice = {
    start: vi.fn((f: (h: Heard) => void) => {
      log.push("start");
      heard = "";
      on = f;
      return over.start?.() ?? Promise.resolve();
    }),
    stop: vi.fn(async () => (log.push("stop"), { text: heard, interrupted: false })),
    cancel: vi.fn(async () => void log.push("cancel")),
    speak: vi.fn((t: string) => (log.push(`speak ${t}`), new Promise<void>((r) => (read = r)))),
    hush: vi.fn(async () => void log.push("hush")),
  };
  const talk = createTalk({ voice, place: () => at.place, send: (p, t) => sent.push(p === "p1" ? t : `${p}: ${t}`), keep: (_p, t) => kept.push(t), changed: () => {}, used });
  return {
    talk, voice, log, sent, kept, at, used,
    say: (t: string) => { heard = t; on({ kind: "words", text: t }); },
    end: (interrupted = false) => on({ kind: "ended", interrupted }),
    readDone: async () => { read?.(); await flush(); },
  };
}
const wait = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flush(); };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("counting voice", () => {
  it("counts each hold that opened the mic", async () => {
    const t = make();
    for (let i = 1; i <= 2; i++) {
      t.talk.holdStart();
      await wait(TAP_MS);
      t.say("Ship it");
      t.talk.holdEnd();
      await flush();
      expect(t.used).toHaveBeenCalledTimes(i);
    }
  });

  it("counts Speak once each time it is turned on, however often it opens the mic", async () => {
    const t = make();
    t.talk.toggleSpeak();
    await flush();
    t.say("One");
    await wait(PAUSE_MS);
    t.talk.reply(["Done."]);
    await flush();
    await t.readDone();
    expect(t.voice.start.mock.calls.length).toBeGreaterThan(1);
    expect(t.used).toHaveBeenCalledTimes(1);
    t.talk.toggleSpeak();
    t.talk.toggleSpeak();
    await flush();
    expect(t.used).toHaveBeenCalledTimes(2);
  });

  it("counts nothing when the mic was refused, or let go before it opened", async () => {
    const refused = make({ start: () => Promise.reject({ code: "mic_denied" }) });
    refused.talk.holdStart();
    await flush();
    refused.talk.holdEnd();
    refused.talk.toggleSpeak();
    await flush();
    expect(refused.used).not.toHaveBeenCalled();
    let open = () => {};
    const slow = make({ start: () => new Promise((r) => (open = r)) });
    slow.talk.holdStart();
    await flush();
    slow.talk.holdEnd();
    open();
    await flush();
    expect(slow.used).not.toHaveBeenCalled();
  });
});

describe("Push to Talk", () => {
  it("records while held and sends on letting go", async () => {
    const t = make();
    t.talk.holdStart();
    await wait(TAP_MS);
    t.say("Ship it");
    expect(t.talk.view()).toMatchObject({ phase: "listening", words: "Ship it" });
    await wait(PAUSE_MS * 3);
    expect(t.sent).toEqual([]);
    t.talk.holdEnd();
    await flush();
    expect(t.sent).toEqual(["Ship it"]);
    expect(t.talk.view()).toEqual({ speak: false, phase: "idle", words: "", problem: null });
  });

  it("a tap, or a hold the system took, sends nothing and closes the mic", async () => {
    const t = make();
    t.talk.holdStart();
    await flush();
    t.say("oops");
    t.talk.holdEnd();
    expect(t.talk.view().problem).toContain("Hold the button");
    t.talk.holdStart();
    await wait(TAP_MS);
    t.say("oops");
    t.talk.holdCancel();
    await flush();
    expect(t.sent).toEqual([]);
    expect(t.log).toEqual(["start", "cancel", "start", "cancel"]);
  });

  it("letting go while the phone still asks for permission closes the mic it then opens", async () => {
    let allow = () => {};
    const t = make({ start: () => new Promise((r) => (allow = r)) });
    t.talk.holdStart();
    await wait(5_000);
    t.talk.holdEnd();
    allow();
    await flush();
    expect(t.log).toEqual(["start", "cancel"]);
    expect(t.talk.view().phase).toBe("idle");
  });

  it("a recording that ended under the finger says so, and leaves its words to the person", async () => {
    const t = make();
    t.talk.holdStart();
    await wait(TAP_MS);
    t.say("Ship it");
    t.end();
    expect(t.talk.view()).toMatchObject({ phase: "idle", problem: expect.stringContaining("microphone stopped") });
    t.talk.holdEnd();
    await flush();
    expect([t.sent, t.kept]).toEqual([[], ["Ship it"]]);
  });

  it.each(["hold", "speak", "off"] as const)("what was let go to be sent goes to its own chat, whatever comes next (%s)", async (next) => {
    const t = make();
    t.talk.holdStart();
    await wait(TAP_MS);
    t.say("Ship it");
    let words = (_: { text: string; interrupted: boolean }) => {};
    t.voice.stop.mockReturnValueOnce(new Promise((r) => (words = r)));
    t.talk.holdEnd();
    if (next === "hold") t.talk.holdStart();
    if (next === "speak") t.talk.toggleSpeak();
    if (next === "off") { t.talk.off(); t.at.place = "p2"; }
    await flush();
    expect(t.voice.start).toHaveBeenCalledTimes(1);
    words({ text: "Ship it now", interrupted: false });
    await flush();
    expect(t.sent).toEqual(["Ship it now"]);
    expect(t.voice.cancel).not.toHaveBeenCalled();
    expect(t.talk.view().phase).toBe(next === "off" ? "idle" : "listening");
  });

  it("letting go of a hold that still waits for the last message doesn't cut that message short", async () => {
    const t = make();
    t.talk.holdStart();
    await wait(TAP_MS);
    t.say("Ship it, but");
    let words = (_: { text: string; interrupted: boolean }) => {};
    t.voice.stop.mockReturnValueOnce(new Promise((r) => (words = r)));
    t.talk.holdEnd();
    t.talk.holdStart();
    await wait(TAP_MS);
    t.talk.holdEnd();
    t.talk.toggleSpeak();
    t.talk.off();
    words({ text: "Ship it, but not main", interrupted: false });
    await flush();
    expect(t.sent).toEqual(["Ship it, but not main"]);
    expect(t.log).toEqual(["start"]);
  });

  it("a reply isn't read until the last message is read to its end", async () => {
    const t = make();
    t.talk.holdStart();
    await wait(TAP_MS);
    t.say("Ship it, but");
    let words = (_: { text: string; interrupted: boolean }) => {};
    t.voice.stop.mockReturnValueOnce(new Promise((r) => (words = r)));
    t.talk.holdEnd();
    t.talk.toggleSpeak();
    t.talk.reply(["Done."]);
    await flush();
    expect(t.voice.speak).not.toHaveBeenCalled();
    words({ text: "Ship it, but not main", interrupted: false });
    await flush();
    expect(t.sent).toEqual(["Ship it, but not main"]);
    expect(t.voice.speak).toHaveBeenCalledWith("Done.");
  });

  it.each(["hold", "speak", "reply"] as const)("a call during the last message stops what waited for it (%s)", async (next) => {
    const t = make();
    t.talk.holdStart();
    await wait(TAP_MS);
    t.say("Ship it");
    let words = (_: { text: string; interrupted: boolean }) => {};
    t.voice.stop.mockReturnValueOnce(new Promise((r) => (words = r)));
    t.talk.holdEnd();
    if (next === "hold") t.talk.holdStart();
    else t.talk.toggleSpeak();
    if (next === "reply") t.talk.reply(["Done."]);
    words({ text: "Ship it", interrupted: true });
    await flush();
    expect(t.sent).toEqual(["Ship it"]);
    expect(t.voice.start).toHaveBeenCalledTimes(1);
    expect(t.voice.speak).not.toHaveBeenCalled();
    expect(t.talk.view()).toMatchObject({ speak: false, phase: "idle", problem: expect.stringContaining("took the sound") });
  });

  it("says why the mic didn't open, and when nothing was heard", async () => {
    const t = make({ start: () => Promise.reject({ code: "mic_denied" }) });
    t.talk.holdStart();
    await flush();
    expect(t.talk.view()).toMatchObject({ phase: "idle", problem: expect.stringContaining("can't use the microphone") });
    const quiet = make();
    quiet.talk.holdStart();
    await wait(TAP_MS);
    quiet.talk.holdEnd();
    await flush();
    expect(quiet.sent).toEqual([]);
    expect(quiet.talk.view().problem).toBe("Yoke didn't hear any words.");
  });
});

describe("Speak", () => {
  it("a phone call turns it off: nothing half said is sent, and the mic and the voice stay closed", async () => {
    const t = make();
    t.talk.toggleSpeak();
    await flush();
    t.say("Delete the");
    t.end(true);
    await wait(PAUSE_MS * 2);
    expect([t.sent, t.kept]).toEqual([[], ["Delete the"]]);
    expect(t.talk.view()).toMatchObject({ speak: false, phase: "idle", problem: expect.stringContaining("took the sound") });

    const s = make();
    s.talk.toggleSpeak();
    await flush();
    s.say("Ship it");
    s.voice.stop.mockResolvedValueOnce({ text: "Ship it", interrupted: true });
    await wait(PAUSE_MS);
    expect(s.sent).toEqual(["Ship it"]);
    expect(s.talk.view()).toMatchObject({ speak: false, phase: "idle", problem: expect.stringContaining("took the sound") });
    expect(s.voice.start).toHaveBeenCalledTimes(1);

    const r = make();
    r.voice.speak.mockRejectedValueOnce({ code: "interrupted" });
    r.talk.toggleSpeak();
    await flush();
    r.talk.reply(["One.", "Two."]);
    await flush();
    expect(r.voice.speak).toHaveBeenCalledTimes(1);
    expect(r.voice.start).toHaveBeenCalledTimes(1);
    expect(r.talk.view().speak).toBe(false);
  });

  it("sends after a pause and listens again, until it is turned off", async () => {
    const t = make();
    t.talk.toggleSpeak();
    await flush();
    t.say("Where are");
    await wait(PAUSE_MS - 100);
    t.say("Where are we");
    await wait(PAUSE_MS - 100);
    expect(t.sent).toEqual([]);
    await wait(100);
    expect(t.sent).toEqual(["Where are we"]);
    expect(t.talk.view()).toMatchObject({ speak: true, phase: "listening", words: "" });
    t.talk.toggleSpeak();
    await flush();
    expect(t.log).toEqual(["start", "stop", "start", "cancel"]);
    expect(t.talk.view()).toMatchObject({ speak: false, phase: "idle" });
  });

  it("reads replies in order with the mic closed, then listens", async () => {
    const t = make();
    t.talk.toggleSpeak();
    await flush();
    t.talk.reply(["One.", "Two."]);
    await flush();
    expect(t.talk.view().phase).toBe("reading");
    await t.readDone();
    await t.readDone();
    expect(t.log).toEqual(["start", "cancel", "speak One.", "speak Two.", "start"]);
  });

  it("hears someone out before it reads a reply", async () => {
    const t = make();
    t.talk.toggleSpeak();
    await flush();
    t.say("And also");
    t.talk.reply(["One."]);
    await wait(PAUSE_MS);
    expect(t.sent).toEqual(["And also"]);
    expect(t.log).toEqual(["start", "stop", "speak One."]);
  });

  it("reads nothing while it is off, and turning it off or closing the chat stops the voice", async () => {
    const t = make();
    t.talk.reply(["One."]);
    await flush();
    expect(t.log).toEqual([]);
    t.talk.toggleSpeak();
    await flush();
    t.talk.reply(["One.", "Two."]);
    await flush();
    t.talk.off();
    await t.readDone();
    expect(t.log).toEqual(["start", "cancel", "speak One.", "hush"]);
  });

  it("holding Push to Talk takes over", async () => {
    const t = make();
    t.talk.toggleSpeak();
    await flush();
    t.talk.holdStart();
    await wait(TAP_MS);
    t.say("Stop there");
    await wait(PAUSE_MS * 2);
    expect(t.sent).toEqual([]);
    t.talk.holdEnd();
    await flush();
    expect(t.sent).toEqual(["Stop there"]);
    expect(t.talk.view()).toMatchObject({ speak: false, phase: "idle" });
  });

  it("listens again when a recording ends in a quiet room, but gives up on a mic that keeps failing", async () => {
    const t = make();
    t.talk.toggleSpeak();
    await flush();
    for (let i = 0; i < ENDS_MAX + 2; i++) {
      await wait(30_000);
      t.end();
      await flush();
    }
    expect(t.talk.view()).toMatchObject({ speak: true, phase: "listening" });
    for (let i = 0; i < ENDS_MAX; i++) {
      t.end();
      await flush();
    }
    expect(t.talk.view()).toMatchObject({ speak: false, phase: "idle", problem: expect.stringContaining("keeps stopping") });
  });
});
