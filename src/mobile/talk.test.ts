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
  const voice = {
    start: vi.fn((f: (h: Heard) => void) => {
      log.push("start");
      heard = "";
      on = f;
      return over.start?.() ?? Promise.resolve();
    }),
    stop: vi.fn(async () => (log.push("stop"), heard)),
    cancel: vi.fn(async () => void log.push("cancel")),
    speak: vi.fn((t: string) => (log.push(`speak ${t}`), new Promise<void>((r) => (read = r)))),
    hush: vi.fn(async () => void log.push("hush")),
  };
  const talk = createTalk({ voice, send: (t) => sent.push(t), changed: () => {} });
  return {
    talk, voice, log, sent,
    say: (t: string) => { heard = t; on({ kind: "words", text: t }); },
    end: () => on({ kind: "ended" }),
    readDone: async () => { read?.(); await flush(); },
  };
}
const wait = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flush(); };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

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

  it("keeps the words of a recording that ended under the finger", async () => {
    const t = make();
    t.talk.holdStart();
    await wait(TAP_MS);
    t.say("Ship it");
    t.end();
    t.voice.stop.mockResolvedValueOnce("");
    t.talk.holdEnd();
    await flush();
    expect(t.sent).toEqual(["Ship it"]);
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
