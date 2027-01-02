import { describe, expect, it, vi } from "vitest";
import { onUsed } from "../called";
import type { MicAuth, VoiceBackend, VoiceEvent, VoiceStatus } from "./backend";
import { FINAL_WAIT_MS, joinTranscript, LOG_EVENTS, LOG_FIELDS, readsAsRequest, ROOM_NOTICE, VoiceController, type Mode } from "./controller";
import { BACKGROUND, banner, barState } from "./present";
import voiceLog from "./voiceLog.json";

/** A backend whose calls are recorded and whose start/stop can be held open. */
function fakeBackend(opts: { mic?: MicAuth; available?: boolean; startError?: { kind: string; message: string } } = {}) {
  const calls: string[] = [];
  /** Each start's `judge` option, in order. */
  const judged: boolean[] = [];
  const logged: string[] = [];
  let listener: ((e: VoiceEvent) => void) | null = null;
  let holdStart: (() => void) | null = null;
  let gateStart = false;
  const status = (): VoiceStatus => ({
    available: true,
    mic: opts.mic ?? "authorized",
    settings_link: (opts.mic ?? "authorized") === "denied",
    model_ready: true,
    model_loaded: true,
    listening: false,
  });
  const backend: VoiceBackend = {
    status: async () => {
      calls.push("status");
      if (opts.available === false) throw { kind: "failed", message: "command voice_status not found" };
      return status();
    },
    prepare: async () => {
      calls.push("prepare");
    },
    start: (o) => {
      calls.push("start");
      judged.push(o?.judge ?? false);
      if (opts.startError) return Promise.reject(opts.startError);
      if (gateStart) return new Promise((r) => (holdStart = () => r("MacBook Microphone")));
      return Promise.resolve("MacBook Microphone");
    },
    stop: async () => {
      calls.push("stop");
      return "";
    },
    openSettings: async () => {
      calls.push("openSettings");
    },
    onEvent: async (cb) => {
      listener = cb;
      return () => (listener = null);
    },
    log: (kind, data, thread) => void logged.push((Object.keys(data).length ? `${kind} ${JSON.stringify(data)}` : kind) + (thread ? ` @${thread}` : "")),
  };
  return {
    backend,
    calls,
    judged,
    logged,
    emit: (e: VoiceEvent) => listener?.(e),
    gateStart: () => (gateStart = true),
    releaseStart: () => holdStart?.(),
  };
}

function prefs(mode: Mode, autoSend = true) {
  const m = new Map<string, string>([
    ["yoke.voice.mode", mode],
    ["yoke.voice.autoSend", String(autoSend)],
  ]);
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

async function setup(mode: Mode, o: Parameters<typeof fakeBackend>[0] & { autoSend?: boolean; inFront?: () => boolean; thread?: () => string | undefined } = {}) {
  const fb = fakeBackend(o);
  let now = 1_000_000;
  const sent: string[] = [];
  let renders = 0;
  const c = new VoiceController({
    backend: fb.backend,
    send: (t) => void sent.push(t),
    onChange: () => void renders++,
    now: () => now,
    prefs: prefs(mode, o.autoSend ?? true),
    inFront: o.inFront,
    thread: o.thread,
  });
  await c.init();
  await flush();
  const advance = (ms: number) => {
    for (let t = 0; t < ms; t += 100) {
      now += 100;
      c.tick();
    }
  };
  /** The clock moves with no ticks in between, as across a sleep. */
  const jump = (ms: number) => {
    now += ms;
    c.tick();
  };
  return { c, fb, sent, advance, jump, renders: () => renders };
}

describe("joinTranscript", () => {
  it("joins segments with one space and ignores empty text", () => {
    expect(joinTranscript("", "Hello.")).toBe("Hello.");
    expect(joinTranscript("Hello.", " world ")).toBe("Hello. world");
    expect(joinTranscript("Hello. ", "world")).toBe("Hello. world");
    expect(joinTranscript("Hello.", "  ")).toBe("Hello.");
    // The chat draws no words on a code block's closing line.
    expect(joinTranscript("```\nnpm ci\n```", "App, run this.")).toBe("```\nnpm ci\n```\nApp, run this.");
    expect(joinTranscript("> ```\n> a\n> ``` ", "Run this.")).toBe("> ```\n> a\n> ```\nRun this.");
    expect(joinTranscript("```\nnpm ci", "test")).toBe("```\nnpm ci test");
    expect(joinTranscript("```\nnpm ci\n```\nApp,", "run this.")).toBe("```\nnpm ci\n```\nApp, run this.");
  });
});

describe("a build without voice", () => {
  it("stays a plain Send composer", async () => {
    const { c, fb } = await setup("speak", { available: false });
    expect(c.view().available).toBe(false);
    expect(c.view().mode).toBe("send");
    c.setMode("speak");
    c.setMode("ptt");
    await flush();
    expect(c.view().mode).toBe("send");
    expect(fb.calls).not.toContain("start");
    expect(barState(c.view()).visible).toBe(false);
  });
});

describe("Speak mode", () => {
  it("opens the mic, shows partial text, and auto-sends after the countdown", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    expect(fb.calls).toContain("start");
    expect(c.view().listening).toBe(true);
    fb.emit({ type: "level", rms: 0.05 });
    fb.emit({ type: "speaking", speaking: true });
    expect(barState(c.view()).caption).toBe("Hearing you");
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "partial", text: "Please file the countdown tuning as its own task." });
    expect(c.view().draft).toBe("Please file the countdown tuning as its own task.");
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).not.toBeNull();
    advance(1_000);
    expect(sent).toEqual([]);
    advance(15_000);
    expect(sent).toEqual(["Please file the countdown tuning as its own task."]);
    expect(c.view().draft).toBe("");
    expect(c.view().countdown).toBeNull();
  });

  it("typing pauses the countdown, then restarts it from a full wait", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship it." });
    fb.emit({ type: "speech-end" });
    advance(1_500);
    c.typed("Ship it. Actually wait");
    expect(c.view().countdown).toMatchObject({ paused: true });
    expect(barState(c.view()).caption).toBe("Paused while you type");
    for (let i = 0; i < 20; i++) {
      advance(500);
      c.typed(`Ship it. Actually wait ${i}`);
    }
    c.typed("Ship it. Actually wait, ship the memo.");
    advance(900);
    expect(sent).toEqual([]);
    expect(c.view().countdown).toMatchObject({ paused: true });
    advance(200);
    expect(c.view().countdown).toMatchObject({ paused: false });
    // Hand-edited, but it ends on a full stop: the full 3 s again, counted from the restart.
    expect(c.view().countdown!.remainingMs).toBeGreaterThan(2_800);
    advance(2_700);
    expect(sent).toEqual([]);
    advance(400);
    expect(sent).toEqual(["Ship it. Actually wait, ship the memo."]);
  });

  it("emptying the box cancels the countdown at once", async () => {
    const { c, fb } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship the memo." });
    fb.emit({ type: "speech-end" });
    c.typed("");
    expect(c.view().countdown).toBeNull();
  });

  it("a hand-off right after typing doesn't leave the next countdown frozen", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    c.typed("for project A");
    const handed = c.handOff();
    await flush();
    fb.emit({ type: "final", text: "" });
    expect(await handed).toBe("for project A");
    await flush();
    fb.emit({ type: "partial", text: "Ship the memo." });
    fb.emit({ type: "speech-end" });
    advance(3_100);
    expect(sent).toEqual(["Ship the memo."]);
  });

  it("moving the caret pauses the countdown too", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship the memo." });
    fb.emit({ type: "speech-end" });
    advance(1_500);
    c.gesture();
    advance(900);
    c.gesture();
    advance(900);
    expect(sent).toEqual([]);
    expect(c.view().countdown).toMatchObject({ paused: true });
    advance(200);
    // Not hand-edited, so the full-stop wait stays 3 s.
    expect(c.view().countdown!.remainingMs).toBeLessThanOrEqual(3_000);
    advance(3_100);
    expect(sent).toEqual(["Ship the memo."]);
  });

  it("typing into an idle box starts no countdown; the next pause sends a finished sentence in 3 s", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    c.typed("Ship the memo.");
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().countdown).toBeNull();
    fb.emit({ type: "partial", text: "Today." });
    fb.emit({ type: "speech-end" });
    advance(2_800);
    expect(sent).toEqual([]);
    advance(300);
    expect(sent).toEqual(["Ship the memo. Today."]);
  });

  it("waits longer for a sentence that doesn't sound finished", async () => {
    const { fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship the memo and" });
    fb.emit({ type: "speech-end" });
    advance(9_900);
    expect(sent).toEqual([]);
    advance(200);
    expect(sent).toEqual(["Ship the memo and"]);
  });

  it("talking again cancels the countdown", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship it." });
    fb.emit({ type: "speech-end" });
    advance(500);
    fb.emit({ type: "speaking", speaking: true });
    expect(c.view().countdown).toBeNull();
    advance(60_000);
    expect(sent).toEqual([]);
  });

  it("with Auto-send off, nothing counts down or sends", async () => {
    const { c, fb, sent, advance } = await setup("speak", { autoSend: false });
    fb.emit({ type: "partial", text: "Ship it." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).toBeNull();
    advance(60_000);
    expect(sent).toEqual([]);
    c.sendNow();
    await flush();
    expect(sent).toEqual(["Ship it."]);
  });

  it("reading Auto-send again, for a project that keeps it off, ends a countdown under way", async () => {
    const fb = fakeBackend();
    const sent: string[] = [];
    let now = 1_000_000;
    let there = false;
    const own = prefs("speak");
    const c = new VoiceController({
      backend: fb.backend,
      send: (t) => void sent.push(t),
      now: () => now,
      prefs: { ...own, get: (k) => (there && k === "yoke.voice.autoSend" ? "false" : own.get(k)) },
    });
    await c.init();
    await flush();
    const wait = (ms: number) => {
      for (let t = 0; t < ms; t += 100) {
        now += 100;
        c.tick();
      }
    };
    fb.emit({ type: "partial", text: "Ship it." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).not.toBeNull();
    there = true;
    c.reloadAutoSend();
    expect([c.view().autoSend, c.view().countdown]).toEqual([false, null]);
    wait(60_000);
    expect(sent).toEqual([]);
    there = false;
    c.reloadAutoSend();
    expect(c.view().autoSend).toBe(true);
  });

  it("leaving Speak closes the mic", async () => {
    const { c, fb } = await setup("speak");
    c.setMode("send");
    await flush();
    expect(fb.calls).toContain("stop");
    expect(c.view().listening).toBe(false);
  });
});

describe("hands-free sends (yoke-07q)", () => {
  it("keeps a one-word utterance in the box, silently, instead of auto-sending it", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ignore." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).toBeNull();
    expect(barState(c.view()).hint).toBe("");
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ignore.");
    c.sendNow();
    await flush();
    expect(sent).toEqual(["Ignore."]);
  });

  it("keeps a draft of only filler words in the box (yoke-n4h)", async () => {
    for (const text of ["Mm-hmm. Yeah.", "Yeah. Yeah.", "Mm-hmm. Um", "Okay. Mm.", "UH-HUH, okay... yes!", "Uh huh. Yeah.", "Mhmm. Um- yeah."]) {
      const { c, fb, sent, advance } = await setup("speak");
      fb.emit({ type: "partial", text });
      fb.emit({ type: "speech-end" });
      expect(c.view().countdown).toBeNull();
      advance(60_000);
      expect(sent).toEqual([]);
      expect(c.view().draft).toBe(text);
    }
  });

  it("still auto-sends a short real request that starts with filler", async () => {
    for (const text of ["Yes, ship it.", "Okay go.", "Yeah do that."]) {
      const { fb, sent, advance } = await setup("speak");
      fb.emit({ type: "partial", text });
      fb.emit({ type: "speech-end" });
      // Each ends on a sentence mark: 3 s, a trailing "that" included.
      advance(3_100);
      expect(sent).toEqual([text]);
    }
  });

  // Room conversation Speak sent on 2026-12-11, kept as heard. Under four words, none asks or
  // tells Yoke anything.
  const ROOM = ["Bye, five.", "too personal.", "So so good.", "So I'm tired.", "real wood.", "Yeah. I mark.", "That one.", "Yeah, much more than Yeah.", "Take me.", "Hit command.", "Yes, 42."];
  it.each(ROOM)("keeps short talk that isn't a request in the box: %j", async (text) => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).toBeNull();
    expect(fb.logged).toContain("arm-skipped-not-request");
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe(text);
  });

  const ASKS = ["Are you there?", "tell me more", "What's this?", "Okay. Why?", "ignore both", "Merge it.", "Can you check", "Let's ship it.", "Yoke, status."];
  it.each(ASKS)("auto-sends a short question or request: %j", async (text) => {
    const { fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text });
    fb.emit({ type: "speech-end" });
    advance(31_000);
    expect(sent).toEqual([text]);
  });

  it.each([
    ["Stop.", true],
    ["Wait, hold on.", true],
    ["Hey Yoke, status.", true],
    ["So, can you", true],
    ["Now ship it", true],
    ["what’s up", true],
    ["Let’s go.", true],
    ["Status, Yoke.", true],
    ["Done？", true],
    ['He said "why?"', true],
    ["Mm-hmm. Okay.", false],
    ["", false],
    ["- 'cool' -", false],
    ["Bye. Stop.", false],
    ["So I'm tired.", false],
    ["Uh-huh, the header looks wrong", true],
    ["No.", false],
    ["Never again.", false],
    ["Don't merge.", true],
    ["So.", false],
    ["Hey, hi", false],
    ["So, um, stop", true],
    ["Then wait.", true],
    ["And approved", true],
    ["Yoke's stuck.", true],
    ["Really?”", true],
    ["(why?)", true],
    ["Uh, I'm", false],
    ["Mm-hmm, 'kay", false],
  ] as const)("readsAsRequest(%j) is %s", (text, want) => {
    expect(readsAsRequest(text)).toBe(want);
  });

  it("auto-sends four words or more without needing a request word", async () => {
    const { fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Yeah, the header looks wrong." });
    fb.emit({ type: "speech-end" });
    advance(3_100);
    expect(sent).toEqual(["Yeah, the header looks wrong."]);
  });

  it("a held short remark arms once more words make it a request", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "That one." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).toBeNull();
    fb.emit({ type: "partial", text: "Why?" });
    fb.emit({ type: "speech-end" });
    advance(3_100);
    expect(sent).toEqual(["That one. Why?"]);
  });

  it("arms once the draft grows past one word", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Okay." });
    fb.emit({ type: "speech-end" });
    fb.emit({ type: "partial", text: "Ship the memo." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).not.toBeNull();
    advance(15_000);
    expect(sent).toEqual(["Okay. Ship the memo."]);
  });

  it("shows the countdown with the immediate-send affordance", async () => {
    const { c, fb, advance } = await setup("speak");
    expect(barState(c.view()).hint).toBe("");
    fb.emit({ type: "partial", text: "Ship the memo." });
    fb.emit({ type: "speech-end" });
    const counting = barState(c.view());
    expect(counting.tone).toBe("counting");
    expect(counting.hint).toBeUndefined();
    expect(counting.caption).toMatch(/^Sending in \d+s$/);
    expect(counting.sendNow).toBe(true);
    advance(1_000);
    expect(barState(c.view()).progress).toBeGreaterThan(counting.progress!);
  });

  it("after typing, the bar shows no hint", async () => {
    const { c } = await setup("speak");
    c.typed("Ship the memo today");
    expect(barState(c.view()).hint).toBe("");
  });

  it("sends an empty draft only when the message carries something else", async () => {
    for (const attached of [true, false]) {
      const fb = fakeBackend();
      const sent: string[] = [];
      const c = new VoiceController({ backend: fb.backend, send: (t) => void sent.push(t), canSendEmpty: () => attached, prefs: prefs("send") });
      await c.init();
      c.sendNow();
      await flush();
      expect(sent).toEqual(attached ? [""] : []);
    }
  });

  it("a second empty press doesn't send again once the attachment has gone", async () => {
    const fb = fakeBackend();
    let attached = true;
    let finish: () => void = () => {};
    const sent: string[] = [];
    const c = new VoiceController({ backend: fb.backend, send: (t) => (sent.push(t), new Promise<void>((r) => (finish = r))), canSendEmpty: () => attached, prefs: prefs("send") });
    await c.init();
    c.sendNow();
    c.sendNow();
    attached = false;
    finish();
    await flush();
    expect(sent).toEqual([""]);
  });

  it("a failed send of only an attachment leaves the draft empty and says why", async () => {
    const fb = fakeBackend();
    const c = new VoiceController({ backend: fb.backend, send: () => Promise.reject(new Error("offline")), canSendEmpty: () => true, prefs: prefs("send") });
    await c.init();
    c.sendNow();
    await flush();
    expect(c.view().draft).toBe("");
    expect(c.view().problem?.kind).toBe("send");
  });

  it.each([
    [false, ["first.png"], ["later.png"]],
    [true, ["first.png", "later.png"], []],
  ] as const)("a later attachment needs its own Send (pressed: %s)", async (pressAgain, sentAfter, left) => {
    const fb = fakeBackend();
    const attached = ["first.png"];
    const sent: string[] = [];
    let finish = () => {};
    const c = new VoiceController({
      backend: fb.backend,
      send: () => {
        sent.push(attached.shift()!);
        if (sent.length === 1) return new Promise<void>((done) => { finish = done; });
      },
      canSendEmpty: () => attached.length > 0,
      prefs: prefs("send"),
    });
    await c.init();
    c.sendNow();
    c.sendNow();
    expect(sent).toEqual(["first.png"]);
    attached.push("later.png");
    if (pressAgain) c.sendNow();
    finish();
    await flush();
    expect(sent).toEqual(sentAfter);
    expect(attached).toEqual(left);
    if (!pressAgain) c.sendNow();
    await flush();
    expect(sent).toEqual(["first.png", "later.png"]);
  });

  it("says press Send for words a failed send handed back", async () => {
    const fb = fakeBackend();
    const c = new VoiceController({ backend: fb.backend, send: () => Promise.reject(new Error("offline")), prefs: prefs("speak") });
    await c.init();
    fb.emit({ type: "partial", text: "Ship the memo." });
    c.sendNow();
    await flush();
    expect(c.view().draft).toBe("Ship the memo.");
    expect(barState(c.view()).hint).toBe("press Send");
  });

  it("logs an empty speech-end as nothing held back", async () => {
    const { fb } = await setup("speak");
    fb.emit({ type: "speech-end" });
    expect(fb.logged).toEqual(['speech-end {"words":0}']);
  });

  it("logs a stale countdown once, not also as a cancel", async () => {
    const { c, fb, sent, jump, renders } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship the memo." });
    fb.emit({ type: "speech-end" });
    const before = renders();
    jump(10 * 60_000);
    expect(renders()).toBe(before + 1);
    expect(sent).toEqual([]);
    expect(fb.logged.filter((l) => l.startsWith("countdown-")).map((l) => l.split(" ")[0])).toEqual(["countdown-arm", "countdown-stale"]);
    expect(c.view().countdown).toBeNull();
  });

  it("names the thread on the line of a countdown that sends, and on no other", async () => {
    let thread = "01PROJECTA";
    const { fb, sent, advance } = await setup("speak", { thread: () => thread });
    fb.emit({ type: "partial", text: "Ship the memo to Bob now." });
    fb.emit({ type: "speech-end" });
    thread = "01PROJECTB";
    advance(15_000);
    expect(sent).toEqual(["Ship the memo to Bob now."]);
    expect(fb.logged.filter((l) => l.includes("@"))).toEqual(["countdown-fire @01PROJECTB"]);
  });

  it("logs a timeline of names and counts, never the words", async () => {
    const { fb, advance } = await setup("speak");
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "speech-end" });
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "partial", text: "Ship the memo." });
    fb.emit({ type: "speech-end" });
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "speech-end" });
    advance(15_000);
    fb.emit({ type: "partial", text: "No." });
    fb.emit({ type: "speech-end" });
    expect(fb.logged).toEqual([
      "speaking-on",
      'speech-end {"words":0}',
      "arm-skipped-speaking",
      "speaking-off",
      'partial {"words":3}',
      'speech-end {"words":3}',
      expect.stringMatching(/^countdown-arm \{"ms":\d+\}$/),
      "speaking-on",
      "countdown-cancel",
      "speaking-off",
      'speech-end {"words":3}',
      expect.stringMatching(/^countdown-arm /),
      "countdown-fire",
      'partial {"words":1}',
      'speech-end {"words":1}',
      "arm-skipped-short",
    ]);
    expect(fb.logged.join(" ")).not.toMatch(/memo|Ship|No\./);
  });

  it("logs only names the Rust side accepts", () => {
    expect({ events: [...LOG_EVENTS], fields: [...LOG_FIELDS] }).toEqual(voiceLog);
  });
});

describe('spoken "send it" after a code block', () => {
  it.each(["```\nnpm ci\n```", "```\nnpm ci\n``` ", "> ```\n> a\n> ```"])("sends the block alone: %j", async (draft) => {
    const { c, fb, sent, advance } = await setup("speak");
    c.typed(draft);
    advance(5_000);
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "partial", text: "Send it." });
    fb.emit({ type: "speech-end" });
    advance(1_000);
    expect(sent).toEqual([draft.trim()]);
  });
});

describe('spoken "send it"', () => {
  const say = (fb: Awaited<ReturnType<typeof setup>>["fb"], text: string) => {
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "partial", text });
    fb.emit({ type: "speech-end" });
  };

  it("at the end of an utterance, sends a second later without the command", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    say(fb, "Ship the memo today. Send it.");
    expect(c.view().countdown).not.toBeNull();
    advance(900);
    expect(sent).toEqual([]);
    advance(100);
    expect(sent).toEqual(["Ship the memo today."]);
    expect(fb.logged).toContain("send-command");
  });

  it("after only filler words, sends nothing", async () => {
    const { fb, sent, advance } = await setup("speak");
    say(fb, "Mm-hmm. Yeah. Send it.");
    advance(60_000);
    expect(sent).toEqual([]);
  });

  it("as its own utterance after a trailing comma, drops the comma", async () => {
    const { fb, sent, advance } = await setup("speak", { autoSend: false });
    say(fb, "Ship the memo,");
    say(fb, "send it");
    advance(1_000);
    expect(sent).toEqual(["Ship the memo"]);
  });

  it("after a Send mid-speech, is judged against the new draft only", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    c.typed("Hello world.");
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "partial", text: "Ship it." });
    c.sendNow();
    await flush();
    fb.emit({ type: "partial", text: "Please send it" });
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "speech-end" });
    advance(1_000);
    expect(fb.logged).not.toContain("send-command");
    expect(sent).toEqual(["Hello world. Ship it."]);
    expect(c.view().draft).toBe("Please send it");
  });

  it("after a failed send, still judges the utterance spoken during it", async () => {
    let fail: (e: Error) => void = () => {};
    let now = 0;
    const fb = fakeBackend();
    const sent: string[] = [];
    const c = new VoiceController({
      backend: fb.backend,
      send: (t) => new Promise((_, rej) => { sent.push(t); fail = rej; }),
      prefs: prefs("speak"),
      now: () => now,
    });
    await c.init();
    fb.emit({ type: "partial", text: "Ship the memo." });
    c.sendNow();
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "partial", text: "Please" });
    fail(new Error("offline"));
    await flush();
    fb.emit({ type: "partial", text: "send it" });
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "speech-end" });
    now += 1_000;
    c.tick();
    await flush();
    expect(fb.logged).not.toContain("send-command");
    expect(sent).toEqual(["Ship the memo."]);
    expect(c.view().draft).toBe("Ship the memo. Please send it");
  });

  it("after a failed send, a command spoken during it sends the handed-back words too", async () => {
    let fail: (e: Error) => void = () => {};
    let now = 0;
    const fb = fakeBackend();
    const sent: string[] = [];
    const c = new VoiceController({
      backend: fb.backend,
      send: (t) => new Promise((ok, rej) => { sent.push(t); fail = sent.length === 1 ? rej : () => {}; if (sent.length > 1) ok(); }),
      prefs: prefs("speak"),
      now: () => now,
    });
    await c.init();
    fb.emit({ type: "partial", text: "Ship the memo." });
    c.sendNow();
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "partial", text: "Ship it. Send it." });
    fail(new Error("offline"));
    await flush();
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "speech-end" });
    now += 1_000;
    c.tick();
    await flush();
    expect(sent).toEqual(["Ship the memo.", "Ship the memo. Ship it."]);
    expect(c.view().draft).toBe("");
  });

  it("waits a moment, so speech that goes on after a hesitation keeps the whole sentence", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    say(fb, "Check the logs. Send it.");
    await flush();
    advance(500);
    expect(sent).toEqual([]);
    say(fb, "to the whole channel.");
    advance(1_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Check the logs. Send it. to the whole channel.");
    advance(15_000);
    expect(sent).toEqual(["Check the logs. Send it. to the whole channel."]);
  });

  it("a failed send during the wait keeps its words when the command fires", async () => {
    let fail: (e: Error) => void = () => {};
    let now = 0;
    const fb = fakeBackend();
    const sent: string[] = [];
    const c = new VoiceController({
      backend: fb.backend,
      send: (t) => new Promise((ok, rej) => { sent.push(t); if (sent.length === 1) fail = rej; else ok(); }),
      prefs: prefs("speak"),
      now: () => now,
    });
    await c.init();
    fb.emit({ type: "partial", text: "Ship the memo." });
    c.sendNow();
    fb.emit({ type: "partial", text: "Ship it. Send it." });
    fb.emit({ type: "speech-end" });
    fail(new Error("offline"));
    await flush();
    now += 1_000;
    c.tick();
    await flush();
    expect(sent).toEqual(["Ship the memo.", "Ship the memo. Ship it."]);
  });

  it("a noise in the wait holds the command; only words cancel it", async () => {
    const { fb, sent, advance } = await setup("speak");
    say(fb, "Ship the memo. Send it.");
    advance(500);
    fb.emit({ type: "speaking", speaking: true });
    advance(2_000);
    expect(sent).toEqual([]);
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "speech-end" });
    advance(900);
    expect(sent).toEqual([]);
    advance(100);
    expect(sent).toEqual(["Ship the memo."]);
  });

  it("leaving Speak in the wait cancels the command", async () => {
    const { c, fb, sent, advance } = await setup("speak", { autoSend: false });
    say(fb, "Ship the memo. Send it.");
    c.setMode("send");
    advance(2_000);
    expect(sent).toEqual([]);
  });

  it("typed at the end of the box, a noise doesn't fire it", async () => {
    const { c, fb, sent } = await setup("speak");
    c.typed("Ship the memo. Send it");
    fb.emit({ type: "speech-end" });
    await flush();
    expect(sent).toEqual([]);
    expect(fb.logged).not.toContain("send-command");
    expect(c.view().draft).toBe("Ship the memo. Send it");
  });

  it("as its own utterance, sends what is already in the box", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    c.typed("Ship the memo");
    say(fb, "Send it.");
    advance(1_000);
    expect(sent).toEqual(["Ship the memo"]);
    expect(c.view().draft).toBe("");
  });

  it("sends even with Auto-send off: it was asked for", async () => {
    const { fb, sent, advance } = await setup("speak", { autoSend: false });
    say(fb, "Ship the memo. Send it.");
    advance(1_000);
    expect(sent).toEqual(["Ship the memo."]);
  });

  it("alone in an empty box, sends nothing and leaves the box empty", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    say(fb, "Send it.");
    await flush();
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("");
  });

  it("is ordinary words mid-sentence, inside a clause, or asked", async () => {
    for (const text of ["Send it to Bob tomorrow.", "Can you send it", "Did you send it?", "If the tests pass, send it."]) {
      const { c, fb, sent } = await setup("speak");
      say(fb, text);
      await flush();
      expect(sent).toEqual([]);
      expect(c.view().draft).toBe(text);
      expect(fb.logged).not.toContain("send-command");
    }
  });

  it("waits for the real pause, not the 8 s segment cut", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "partial", text: "Ship the memo. Send it" });
    fb.emit({ type: "speech-end" });
    advance(1_000);
    expect(fb.logged).not.toContain("send-command");
    expect(sent).toEqual([]);
    fb.emit({ type: "partial", text: "to Bob." });
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "speech-end" });
    await flush();
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo. Send it to Bob.");
  });
});

describe("only the owner's voice (speaker check)", () => {
  const other = { score: 0.12, matched: false };
  const owner = { score: 0.71, matched: true };

  it("holds words that aren't the owner's voice: never in the draft, never sent", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Let's move all this stuff away from the door.", voice: other });
    fb.emit({ type: "speech-end" });
    advance(20_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("");
    expect(c.view().countdown).toBeNull();
    expect(c.view().held).toEqual({ text: "Let's move all this stuff away from the door.", count: 1 });
    expect(fb.logged).toContain('held-not-you {"words":9,"score":12}');
  });

  it("sends the owner's words and holds the room's, spoken in one stretch", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Please rerun the failing test on main.", voice: owner });
    fb.emit({ type: "partial", text: "Did you feed the dog this morning?", voice: other });
    fb.emit({ type: "speech-end" });
    advance(20_000);
    expect(sent).toEqual(["Please rerun the failing test on main."]);
    expect(c.view().held?.count).toBe(1);
  });

  it("holds speech it couldn't check once a voice is enrolled, and says so", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    // The shape the backend sends when the voice model is missing or fails to measure.
    const unchecked = { score: 0, matched: false, unchecked: "model" as const };
    fb.emit({ type: "partial", text: "Let's move all this stuff away from the door.", voice: unchecked });
    fb.emit({ type: "speech-end" });
    advance(20_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("");
    expect(c.view().countdown).toBeNull();
    expect(c.view().held).toEqual({ text: "Let's move all this stuff away from the door.", count: 1, unchecked: "model" });
    expect(fb.logged.filter((l) => l.startsWith("held-unchecked"))).toEqual(['held-unchecked {"words":9}']);
    // Only the latest is described: a scored one after it shows as plainly not you.
    fb.emit({ type: "partial", text: "Did you feed the dog this morning?", voice: other });
    expect(c.view().held).toEqual({ text: "Did you feed the dog this morning?", count: 2 });
    c.dismissHeld();
    expect(c.view().held).toBeNull();
    fb.emit({ type: "partial", text: "Let's move all this stuff away from the door.", voice: unchecked });
    expect(fb.logged.filter((l) => l.startsWith("held-unchecked"))).toHaveLength(2);
    expect(c.view().held?.count).toBe(1);
    // It was me still moves it into the box, where it waits for Send.
    c.claimHeld();
    expect(c.view().draft).toBe("Let's move all this stuff away from the door.");
    advance(20_000);
    expect(sent).toEqual([]);
  });

  it("passes words too short to judge to the usual rules", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship the fix now please." });
    fb.emit({ type: "speech-end" });
    advance(20_000);
    expect(sent).toEqual(["Ship the fix now please."]);
    expect(c.view().held).toBeNull();
  });

  it("words put back into the box wait for Send, ahead of what was said since", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "and the logs." });
    c.handBack("Check the relay");
    expect(c.view().draft).toBe("Check the relay and the logs.");
    fb.emit({ type: "speech-end" });
    advance(20_000);
    expect(sent).toEqual([]);
    c.sendNow();
    await vi.waitFor(() => expect(sent).toEqual(["Check the relay and the logs."]));
  });

  it("It was me moves the latest held words into the box, where they wait for Send", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Bye, see you at five then.", voice: other });
    fb.emit({ type: "partial", text: "Add a retry to the relay client.", voice: other });
    fb.emit({ type: "speech-end" });
    expect(c.view().held).toEqual({ text: "Add a retry to the relay client.", count: 2 });
    c.claimHeld();
    expect(c.view().draft).toBe("Add a retry to the relay client.");
    // The one before it is still held, not lost.
    expect(c.view().held).toEqual({ text: "Bye, see you at five then.", count: 1 });
    c.dismissHeld();
    expect(c.view().held).toBeNull();
    advance(20_000);
    expect(sent).toEqual([]);
    c.sendNow();
    await flush();
    expect(sent).toEqual(["Add a retry to the relay client."]);
    expect(fb.logged).toContain("held-claimed");
  });

  it("It was me stops a countdown already running, so the claimed words wait for Send", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Please rerun the failing test on main.", voice: owner });
    fb.emit({ type: "partial", text: "And the flaky relay one too.", voice: other });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).not.toBeNull();
    c.claimHeld();
    expect(c.view().countdown).toBeNull();
    advance(20_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Please rerun the failing test on main. And the flaky relay one too.");
  });

  it("Speak asks the backend to score voices; Push to talk doesn't", async () => {
    const { c, fb } = await setup("speak");
    expect(fb.judged).toEqual([true]);
    c.setMode("ptt");
    await flush();
    c.pttDown();
    await flush();
    expect(fb.judged).toEqual([true, false]);
  });

  it("switching to Speak during a Push to talk hold reopens the mic to score voices", async () => {
    const { c, fb } = await setup("ptt");
    c.pttDown();
    await flush();
    expect(fb.judged).toEqual([false]);
    c.setMode("speak");
    await flush();
    await flush();
    expect(fb.judged).toEqual([false, true]);
    expect(c.view().listening).toBe(true);
  });

  it("Dismiss clears the notice; changing mode does too", async () => {
    const { c, fb } = await setup("speak");
    fb.emit({ type: "partial", text: "Bye, five.", voice: other });
    expect(c.view().held).not.toBeNull();
    c.dismissHeld();
    expect(c.view().held).toBeNull();
    fb.emit({ type: "partial", text: "Bye, five.", voice: other });
    expect(c.view().held).not.toBeNull();
    c.setMode("send");
    expect(c.view().held).toBeNull();
  });

  it("Push to talk takes every voice: holding the key says who is talking", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    fb.emit({ type: "partial", text: "Is the build green on main?", voice: other });
    c.pttUp();
    await flush();
    fb.emit({ type: "final", text: "Is the build green on main?" });
    await flush();
    await flush();
    advance(3_000);
    expect(sent).toEqual(["Is the build green on main?"]);
    expect(c.view().held).toBeNull();
  });
});

describe("Push to talk", () => {
  it("keeps the mic closed at rest, opens it while held, and sends a countdown after the release", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    expect(fb.calls).not.toContain("start");
    expect(barState(c.view())).toMatchObject({ caption: "Fn to talk", captionKey: "Fn" });
    c.pttDown();
    await flush();
    expect(fb.calls).toContain("start");
    fb.emit({ type: "partial", text: "Hello AD." });
    c.pttUp();
    await flush();
    expect(fb.calls).toContain("stop");
    // The last words and `final` may arrive after stop() resolves; the send waits for them.
    expect(sent).toEqual([]);
    fb.emit({ type: "partial", text: "Is the build green?" });
    fb.emit({ type: "final", text: "Hello AD. Is the build green?" });
    await flush();
    await flush();
    expect(sent).toEqual([]);
    expect(c.view().listening).toBe(false);
    expect(barState(c.view())).toMatchObject({ caption: "Sending in 3s", tone: "counting", levels: false, sendNow: true });
    advance(2_900);
    expect(sent).toEqual([]);
    expect(barState(c.view()).caption).toBe("Sending in 1s");
    advance(100);
    expect(sent).toEqual(["Hello AD. Is the build green?"]);
    expect(barState(c.view()).caption).toBe("Fn to talk");
  });

  it("let go mid-sentence, it waits longer", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Please send the memo to", advance);
    expect(barState(c.view()).caption).toBe("Sending in 10s");
    advance(9_900);
    expect(sent).toEqual([]);
    advance(100);
    expect(sent).toEqual(["Please send the memo to"]);
  });

  it("pressing the key again stops the send, and the words wait in the box", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    advance(1_000);
    c.pttDown();
    expect(c.view().countdown).toBeNull();
    advance(60_000);
    c.pttUp();
    await flush();
    fb.emit({ type: "final", text: "" });
    await flush();
    await flush();
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob.");
    expect(barState(c.view()).caption).toBe("Fn to talk");
    c.sendNow();
    await flush();
    expect(sent).toEqual(["Ship the memo to Bob."]);
  });

  it("words said on the second press join the first, and the wait starts over", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    advance(2_000);
    await holdSaying(c, fb, "Then tell Ana.", advance);
    expect(barState(c.view()).caption).toBe("Sending in 3s");
    advance(3_000);
    expect(sent).toEqual(["Ship the memo to Bob. Then tell Ana."]);
  });

  it("a second press before the last words of the first are in stops that send too", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    fb.emit({ type: "partial", text: "Ship the memo to Bob." });
    c.pttUp();
    c.pttDown();
    await flush();
    c.pttUp();
    await flush();
    fb.emit({ type: "final", text: "" });
    await flush();
    await flush();
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob.");
  });

  it("the first press's last words, arriving after the second, don't send either", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    c.pttUp();
    await flush();
    c.pttDown();
    await flush();
    c.pttUp();
    await flush();
    fb.emit({ type: "partial", text: "Ship the memo to Bob." });
    fb.emit({ type: "final", text: "Ship the memo to Bob." });
    await flush();
    await flush();
    fb.emit({ type: "final", text: "" });
    await flush();
    await flush();
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob.");
  });

  it("nor when a slow Mac takes longer over them than the wait for a final", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    let closed = () => {};
    const stop = fb.backend.stop;
    fb.backend.stop = () => new Promise((r) => (closed = () => r("")));
    vi.useFakeTimers();
    try {
      c.pttUp();
      c.pttDown();
      c.pttUp();
      await vi.advanceTimersByTimeAsync(FINAL_WAIT_MS + 1_000);
      fb.emit({ type: "partial", text: "Ship the memo to Bob." });
      fb.emit({ type: "final", text: "Ship the memo to Bob." });
      fb.backend.stop = stop;
      closed();
      await vi.advanceTimersByTimeAsync(FINAL_WAIT_MS);
    } finally {
      vi.useRealTimers();
    }
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob.");
  });

  it("words said on the second press send both, when the first's come late", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    c.pttUp();
    await flush();
    c.pttDown();
    await flush();
    fb.emit({ type: "partial", text: "Ship the memo to Bob." });
    fb.emit({ type: "final", text: "Ship the memo to Bob." });
    c.pttUp();
    await flush();
    await flush();
    expect(c.view().countdown).toBeNull();
    fb.emit({ type: "partial", text: "Then tell Ana." });
    fb.emit({ type: "final", text: "Then tell Ana." });
    await flush();
    await flush();
    advance(3_000);
    expect(sent).toEqual(["Ship the memo to Bob. Then tell Ana."]);
  });

  it("something attached with no words counts down too, and the key stops it", async () => {
    let attached = true;
    const fb = fakeBackend();
    let now = 1_000_000;
    const sent: string[] = [];
    const c = new VoiceController({ backend: fb.backend, send: (t) => void (sent.push(t), (attached = false)), now: () => now, prefs: prefs("ptt"), canSendEmpty: () => attached });
    await c.init();
    await flush();
    const advance = (ms: number) => {
      for (let t = 0; t < ms; t += 100) {
        now += 100;
        c.tick();
      }
    };
    await holdSaying(c, fb, "", advance);
    expect(barState(c.view()).caption).toBe("Sending in 3s");
    await holdSaying(c, fb, "", advance);
    advance(20_000);
    expect(sent).toEqual([]);
    await holdSaying(c, fb, "", advance);
    advance(3_000);
    expect(sent).toEqual([""]);
    await holdSaying(c, fb, "", advance);
    expect(c.view().countdown, "nothing to send").toBeNull();

    attached = true;
    await holdSaying(c, fb, "", advance);
    expect(c.view().countdown).not.toBeNull();
    attached = false;
    advance(100);
    expect(c.view().countdown, "taken off the message").toBeNull();
    expect(barState(c.view()).caption).not.toContain("Sending");

    const before = sent.length;
    attached = true;
    c.setPlayback(true);
    await holdSaying(c, fb, "", advance);
    attached = false;
    advance(100);
    c.typed("Ship the memo to Bob.");
    c.setPlayback(false);
    advance(20_000);
    expect(sent.length, "taken off while a reply played").toBe(before);
    c.typed("");

    attached = true;
    await holdSaying(c, fb, "", advance);
    c.setPlayback(true);
    c.setBackground(true);
    now += 60_000;
    c.setBackground(false);
    c.setPlayback(false);
    advance(20_000);
    expect(sent, "away too long while a reply played").toEqual([""]);

    c.setMode("speak");
    await flush();
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "speech-end" });
    advance(20_000);
    expect(sent, "a cough in Speak").toEqual([""]);
  });

  it.each([
    ["a switch from Speak", (c: VoiceController) => c.setMode("ptt"), "Ship the memo to Bob."],
    ["words handed back", (c: VoiceController) => c.handBack("Ask Ana first."), "Ask Ana first. Ship the memo to Bob."],
    ["a place change", (c: VoiceController) => c.holdSend(), "Ship the memo to Bob."],
  ] as const)("a Speak countdown that reply audio held doesn't send after %s", async (_, act, draft) => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship the memo to Bob." });
    fb.emit({ type: "speech-end" });
    c.setPlayback(true);
    act(c);
    c.setPlayback(false);
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe(draft);
  });

  it("nor does the next conversation's draft, after a hand-off during reply audio", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    c.setPlayback(true);
    expect(await c.handOff()).toBe("Ship the memo to Bob.");
    c.typed("Another project's draft.");
    c.setPlayback(false);
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Another project's draft.");
  });

  it("the key pressed as part of a shortcut stops the send too", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    c.pttDown();
    c.pttAbandon();
    await flush();
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob.");
  });

  it("a click in the box holds the send as in Speak, and typing starts the wait over", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    advance(2_500);
    c.gesture();
    expect(barState(c.view()).caption).toBe("Paused while you type");
    advance(900);
    c.typed("Ship the memo to Ana.");
    advance(900);
    expect(barState(c.view()).caption).toBe("Paused while you type");
    advance(100);
    expect(barState(c.view()).caption).toBe("Sending in 3s");
    expect(sent).toEqual([]);
    advance(3_000);
    expect(sent).toEqual(["Ship the memo to Ana."]);
  });

  it("emptying the box stops the send", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    c.typed("");
    expect(c.view().countdown).toBeNull();
    advance(60_000);
    expect(sent).toEqual([]);
  });

  it("a pause while the key is held starts no countdown", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "partial", text: "Ship the memo to Bob." });
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "speech-end" });
    advance(20_000);
    expect(c.view().countdown).toBeNull();
    expect(sent).toEqual([]);
  });

  it("counts down with Speak's Auto-send off: letting go asks for the send", async () => {
    const { c, fb, sent, advance } = await setup("ptt", { autoSend: false });
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    advance(3_000);
    expect(sent).toEqual(["Ship the memo to Bob."]);
  });

  it.each(["send", "speak"] as const)("switching to %s stops the send", async (mode) => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    c.setMode(mode);
    await flush();
    expect(c.view().countdown).toBeNull();
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob.");
  });

  it("a countdown begun in Speak doesn't send after switching to Push to talk", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship the memo to Bob." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).not.toBeNull();
    c.setMode("ptt");
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob.");
  });

  it("away from Yoke the send waits and says so; back soon it starts over, back late it's left for Send", async () => {
    const { c, fb, sent, advance, jump } = await setup("ptt");
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    c.setBackground(true);
    advance(5_000);
    expect(sent).toEqual([]);
    expect(barState(c.view()).caption).toBe(BACKGROUND);
    c.setBackground(false);
    expect(barState(c.view()).caption).toBe("Sending in 3s");
    c.setBackground(true);
    jump(60_000);
    c.setBackground(false);
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob.");
  });

  it("reply audio holds the send, which waits in full once it ends; the key pressed meanwhile stops it", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    c.setPlayback(true);
    advance(20_000);
    expect(sent).toEqual([]);
    c.setPlayback(false);
    expect(barState(c.view()).caption).toBe("Sending in 3s");
    c.setPlayback(true);
    c.pttDown();
    c.pttUp();
    await flush();
    await flush();
    c.setPlayback(false);
    advance(60_000);
    expect(sent).toEqual([]);
  });

  it.each(["its last words come", "the key is released over a typed draft"])("reply audio already playing when %s holds the send too, and the key stops it", async (when) => {
    const { c, fb, sent, advance } = await setup("ptt");
    const playInto = async () => {
      if (when.startsWith("its")) {
        c.pttDown();
        await flush();
        fb.emit({ type: "partial", text: "Ship the memo to Bob." });
        c.pttUp();
        await flush();
        c.setPlayback(true);
        fb.emit({ type: "final", text: "Ship the memo to Bob." });
      } else {
        c.typed("Ship the memo to Bob.");
        c.setPlayback(true);
        c.pttDown();
        c.pttUp();
      }
      await flush();
      await flush();
      advance(20_000);
      expect(sent).toEqual([]);
      expect(c.view().countdown).toBeNull();
    };
    await playInto();
    // Pressed while it waits: the words stay, and nothing counts down once the reply ends.
    c.pttDown();
    c.pttUp();
    await flush();
    await flush();
    c.setPlayback(false);
    advance(60_000);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob.");
    c.typed("");
    await playInto();
    c.setPlayback(false);
    expect(barState(c.view()).caption).toBe("Sending in 3s");
    advance(2_900);
    expect(sent).toEqual([]);
    advance(200);
    expect(sent).toEqual(["Ship the memo to Bob."]);
  });

  it("words typed while a reply plays aren't sent for a press that had nothing to send; the next press sends them", async () => {
    const { c, sent, advance } = await setup("ptt");
    const press = async () => {
      c.pttDown();
      c.pttUp();
      await flush();
      await flush();
    };
    c.setPlayback(true);
    await press();
    c.typed("Ship the memo to Bob.");
    c.setPlayback(false);
    advance(60_000);
    expect(sent).toEqual([]);
    c.typed("");
    c.setPlayback(true);
    await press();
    c.typed("Ship the memo to Bob.");
    await press();
    c.setPlayback(false);
    advance(10_000);
    expect(sent).toEqual(["Ship the memo to Bob."]);
  });

  it("emptying the box while a reply plays drops the send it held", async () => {
    const { c, sent, advance } = await setup("ptt");
    c.typed("Ship the memo to Bob.");
    c.setPlayback(true);
    c.pttDown();
    c.pttUp();
    await flush();
    await flush();
    c.typed("");
    c.typed("Wait for Ana.");
    c.setPlayback(false);
    advance(60_000);
    expect(sent).toEqual([]);
  });

  it("a hold whose stream dies keeps the words heard so far in the box, unsent", async () => {
    const { c, fb, sent } = await setup("ptt");
    c.pttDown();
    await flush();
    fb.emit({ type: "partial", text: "Ship the" });
    fb.emit({ type: "error", message: "microphone stream error: device unplugged" });
    c.pttUp();
    await flush();
    fb.emit({ type: "final", text: "" });
    await flush();
    await flush();
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the");
    expect(c.view().micFailed).toBe(true);
  });

  it("an abandoned hold closes the mic and sends nothing", async () => {
    const { c, fb, sent } = await setup("ptt");
    c.pttDown();
    await flush();
    fb.emit({ type: "partial", text: "never mind" });
    c.pttAbandon();
    await flush();
    fb.emit({ type: "final", text: "never mind" });
    await flush();
    expect(fb.calls).toContain("stop");
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("never mind");
  });

  it("a tap released before the mic finished opening still closes it", async () => {
    const fb0 = await setup("ptt");
    const { c, fb } = fb0;
    fb.gateStart();
    c.pttDown();
    await flush();
    c.pttUp();
    await flush();
    expect(fb.calls.filter((x) => x === "stop")).toHaveLength(0);
    fb.releaseStart();
    await flush();
    await flush();
    expect(fb.calls.filter((x) => x === "stop")).toHaveLength(1);
    expect(c.view().listening).toBe(false);
  });

  it("releasing with a typed draft and no speech counts down to send the draft", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.typed("typed by hand");
    c.pttDown();
    await flush();
    c.pttUp();
    await flush();
    fb.emit({ type: "final", text: "" });
    await flush();
    await flush();
    // Typed just before the press: the wait starts once the typing has settled, a second on.
    advance(10_900);
    expect(sent).toEqual([]);
    advance(100);
    expect(sent).toEqual(["typed by hand"]);
  });

  it("a hold that hears nothing doesn't resend words a failed send handed back", async () => {
    const fb = fakeBackend();
    const attempts: string[] = [];
    const c = new VoiceController({
      backend: fb.backend,
      send: (t) => {
        attempts.push(t);
        return Promise.reject(new Error("kitchen reply unreadable"));
      },
      prefs: prefs("ptt"),
    });
    await c.init();
    await flush();
    c.typed("https://chief.bot/shared/capture/e123");
    c.sendNow();
    await flush();
    expect(c.view().draft).toBe("https://chief.bot/shared/capture/e123");
    // ⌘ is also every shortcut's modifier: each quick ⌘-press is a hold that hears nothing.
    for (let i = 0; i < 3; i++) {
      c.pttDown();
      await flush();
      c.pttUp();
      await flush();
      fb.emit({ type: "final", text: "" });
      await flush();
      await flush();
    }
    expect(attempts).toHaveLength(1);
    expect(c.view().draft).toBe("https://chief.bot/shared/capture/e123");
    expect(fb.logged).toContain("ptt-skipped-handed-back");
  });

  it("a hold that hears nothing doesn't send words handed back to the box, which go ahead of its draft", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.typed("Then tell Ana.");
    c.handBack("Ship the memo.");
    expect(c.view().draft).toBe("Ship the memo. Then tell Ana.");
    await holdSaying(c, fb, "", advance);
    expect(sent).toEqual([]);
    expect(fb.logged).toContain("ptt-skipped-handed-back");
    c.sendNow();
    await flush();
    expect(sent).toEqual(["Ship the memo. Then tell Ana."]);
  });

  /** One hold that hears `words`, released; returns once the release has settled. */
  async function holdSaying(c: VoiceController, fb: ReturnType<typeof fakeBackend>, words: string, advance: (ms: number) => void, ms = 1_500) {
    c.pttDown();
    await flush();
    if (words) fb.emit({ type: "partial", text: words });
    advance(ms);
    c.pttUp();
    await flush();
    fb.emit({ type: "final", text: words });
    await flush();
    await flush();
  }

  it.each(["Mm-hmm.", "Yeah.", "Mm.", "Okay. Yeah.", "Hello."])("a hold that hears only %j keeps it in the box, unsent", async (words) => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, words, advance);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe(words);
    expect(fb.logged).toContain("ptt-held-short");
  });

  it("stray filler heard over a typed draft holds the draft too, and Send still sends it", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.typed("typed by hand");
    await holdSaying(c, fb, "Mm-hmm.", advance);
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("typed by hand Mm-hmm.");
    c.sendNow();
    await flush();
    expect(sent).toEqual(["typed by hand Mm-hmm."]);
  });

  it("a short real request after a typed draft still sends", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.typed("The memo is ready.");
    await holdSaying(c, fb, "Ship it.", advance);
    advance(3_000);
    expect(sent).toEqual(["The memo is ready. Ship it."]);
  });

  it("judges each hold by its own words: a real request after a held one sends both", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    await holdSaying(c, fb, "Mm-hmm.", advance);
    expect(sent).toEqual([]);
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    advance(3_000);
    expect(sent).toEqual(["Mm-hmm. Ship the memo to Bob."]);
  });

  it("text typed in the box during a hold doesn't count as heard", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    c.typed("Ship the memo to Bob");
    fb.emit({ type: "partial", text: "Yeah." });
    advance(1_000);
    c.pttUp();
    await flush();
    fb.emit({ type: "final", text: "Yeah." });
    await flush();
    await flush();
    expect(sent).toEqual([]);
    expect(c.view().draft).toBe("Ship the memo to Bob Yeah.");
  });

  it("an abandoned hold's words don't count toward the next hold", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    fb.emit({ type: "partial", text: "Mm-hmm." });
    c.pttAbandon();
    await flush();
    fb.emit({ type: "final", text: "Mm-hmm." });
    await flush();
    await holdSaying(c, fb, "Yeah.", advance);
    expect(sent).toEqual([]);
    expect(fb.logged).toContain('ptt-release {"words":1,"ms":1500}');
  });

  it("names the thread on a push-to-talk release and on its send", async () => {
    const { c, fb, sent, advance } = await setup("ptt", { thread: () => "01PROJECTA" });
    await holdSaying(c, fb, "Ship the memo to Bob.", advance);
    advance(3_000);
    expect(sent).toEqual(["Ship the memo to Bob."]);
    expect(fb.logged.filter((l) => l.includes("@"))).toEqual(['ptt-release {"words":5,"ms":1500} @01PROJECTA', "countdown-fire @01PROJECTA"]);
  });

  it("words that arrive after the release, before the last of them, are judged with the hold", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    fb.emit({ type: "partial", text: "Ship" });
    c.pttUp();
    await flush();
    fb.emit({ type: "partial", text: "the memo." });
    fb.emit({ type: "final", text: "Ship the memo." });
    await flush();
    await flush();
    advance(3_000);
    expect(sent).toEqual(["Ship the memo."]);
  });

  it("leaving Push to talk while a release waits for its last words sends nothing", async () => {
    const { c, fb, sent, advance } = await setup("ptt");
    c.pttDown();
    await flush();
    fb.emit({ type: "partial", text: "Mm-hmm." });
    c.pttUp();
    await flush();
    c.setMode("send");
    fb.emit({ type: "final", text: "Mm-hmm." });
    await flush();
    await flush();
    expect(sent).toEqual([]);
    c.setMode("ptt");
    await flush();
    await holdSaying(c, fb, "Yeah.", advance);
    expect(sent).toEqual([]);
    expect(fb.logged).toContain('ptt-release {"words":1,"ms":1500}');
  });

  it("logs each release with how long it was held and how many words it heard, never the words", async () => {
    const { c, fb, advance } = await setup("ptt");
    await holdSaying(c, fb, "Is the build green?", advance, 1_200);
    expect(fb.logged).toContain('ptt-release {"words":4,"ms":1200}');
    expect(fb.logged.join(" ")).not.toMatch(/build/);
  });
});

describe("microphone permission", () => {
  it("denied: never opens the mic and offers System Settings", async () => {
    const { c, fb } = await setup("speak", { mic: "denied" });
    expect(fb.calls).not.toContain("start");
    expect(barState(c.view())).toMatchObject({ caption: "Microphone blocked", tone: "blocked" });
    expect(banner(c.view())).toMatchObject({ settings: true });
    c.openSettings();
    await flush();
    expect(fb.calls).toContain("openSettings");
  });

  it("granting access in System Settings reopens the mic on the next refresh", async () => {
    const o: { mic: MicAuth } = { mic: "denied" };
    const { c, fb } = await setup("speak", o);
    expect(fb.calls).not.toContain("start");
    o.mic = "authorized";
    await c.refreshStatus();
    await flush();
    expect(fb.calls).toContain("start");
    expect(c.view().problem).toBeNull();
    expect(c.view().listening).toBe(true);
  });

  it("restricted: blocked, with no System Settings link", async () => {
    const { c, fb } = await setup("speak", { mic: "restricted" });
    expect(fb.calls).not.toContain("start");
    expect(banner(c.view())).toMatchObject({ settings: false });
  });

  it("an unanswered prompt is not retried in a loop, and Try again retries", async () => {
    const { c, fb } = await setup("speak", {
      mic: "not-determined",
      startError: { kind: "mic-unanswered", message: "The microphone prompt went unanswered." },
    });
    await flush();
    expect(fb.calls.filter((x) => x === "start")).toHaveLength(1);
    expect(banner(c.view())).toMatchObject({ settings: false, retry: true });
    c.retry();
    await flush();
    await flush();
    expect(fb.calls.filter((x) => x === "start")).toHaveLength(2);
  });
});

describe("a mic error while permission reads as granted", () => {
  it("does not retry start in a loop", async () => {
    const { c, fb } = await setup("speak", {
      mic: "authorized",
      startError: { kind: "mic-unanswered", message: "The microphone prompt went unanswered." },
    });
    for (let i = 0; i < 10; i++) await flush();
    expect(fb.calls.filter((x) => x === "start")).toHaveLength(1);
    expect(c.view().problem?.kind).toBe("mic-unanswered");
  });
});

describe("review fixes", () => {
  it("a speech-end while still speaking (the 8 s segment cap) does not start the countdown", async () => {
    const { c, fb } = await setup("speak");
    fb.emit({ type: "speaking", speaking: true });
    fb.emit({ type: "partial", text: "This is a long sentence that keeps going." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).toBeNull();
    fb.emit({ type: "speaking", speaking: false });
    fb.emit({ type: "partial", text: "And then it ends." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).not.toBeNull();
  });

  it("destroy during a start that is still running closes the mic once it opens", async () => {
    const { c, fb } = await setup("ptt");
    fb.gateStart();
    c.pttDown();
    await flush();
    c.destroy();
    fb.releaseStart();
    await flush();
    await flush();
    expect(fb.calls.filter((x) => x === "stop")).toHaveLength(1);
  });

  it("Try again after a stream error restarts the mic", async () => {
    const { c, fb } = await setup("speak");
    fb.emit({ type: "error", message: "microphone stream error: device unplugged" });
    await flush();
    expect(c.view().listening).toBe(false);
    expect(banner(c.view())).toMatchObject({ retry: true });
    c.retry();
    await flush();
    await flush();
    expect(fb.calls.filter((x) => x === "stop")).toHaveLength(1);
    expect(fb.calls.filter((x) => x === "start")).toHaveLength(2);
    expect(c.view().problem).toBeNull();
    expect(c.view().listening).toBe(true);
  });

  it("a stream error keeps its message even if closing the dead stream fails", async () => {
    const { c, fb } = await setup("speak");
    fb.backend.stop = () => Promise.reject({ kind: "failed", message: "the speech pipeline stopped unexpectedly" });
    fb.emit({ type: "error", message: "microphone stream error: device unplugged" });
    await flush();
    expect(c.view().problem).toEqual({ kind: "stream", message: "microphone stream error: device unplugged" });
  });

  it("Try again in Push to talk reloads the model after a failed prepare", async () => {
    const fb = fakeBackend();
    let prepares = 0;
    fb.backend.prepare = async () => {
      prepares += 1;
      if (prepares === 1) throw { kind: "model", message: "speech model download failed" };
    };
    const c = new VoiceController({ backend: fb.backend, send: () => {}, prefs: prefs("ptt") });
    await c.init();
    await flush();
    expect(c.view().problem?.kind).toBe("model");
    expect(banner(c.view())).toMatchObject({ retry: true });
    c.retry();
    await flush();
    await flush();
    expect(prepares).toBe(2);
    expect(c.view().problem).toBeNull();
    expect(fb.calls).not.toContain("start");
  });

  it("a send failure banner clears on the next successful send", async () => {
    const fb = fakeBackend();
    let fail = true;
    const c = new VoiceController({
      backend: fb.backend,
      send: () => (fail ? Promise.reject({ kind: "unreachable", message: "kitchen unreachable" }) : Promise.resolve()),
      prefs: prefs("send"),
    });
    await c.init();
    c.typed("hello");
    c.sendNow();
    await flush();
    expect(c.view().problem?.kind).toBe("send");
    fail = false;
    c.sendNow();
    await flush();
    expect(c.view().problem).toBeNull();
  });

  it("turning Auto-send off mid-countdown cancels it", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship it." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).not.toBeNull();
    c.setAutoSend(false);
    expect(c.view().countdown).toBeNull();
    advance(60_000);
    expect(sent).toEqual([]);
  });
});

describe("sending", () => {
  it("gives the words back if the send fails", async () => {
    const fb = fakeBackend();
    const c = new VoiceController({
      backend: fb.backend,
      send: () => Promise.reject({ kind: "unreachable", message: "kitchen unreachable" }),
      prefs: prefs("send"),
    });
    await c.init();
    c.typed("hello");
    c.sendNow();
    await flush();
    expect(c.view().draft).toBe("hello");
    expect(c.view().problem).toEqual({ kind: "send", message: "kitchen unreachable" });
  });

  it("does not send an empty draft", async () => {
    const { c, sent } = await setup("send");
    c.typed("   ");
    c.sendNow();
    await flush();
    expect(sent).toEqual([]);
  });
});

describe("handing off to another conversation", () => {
  it("waits for the last words, returns the draft, then listens again", async () => {
    const { c, fb } = await setup("speak");
    fb.emit({ type: "partial", text: "File the countdown" });
    const handed = c.handOff();
    await flush();
    expect(fb.calls.filter((x) => x === "stop")).toHaveLength(1);
    // Words still being transcribed when the mic closed belong to this draft.
    fb.emit({ type: "partial", text: "as its own task." });
    fb.emit({ type: "final", text: "" });
    expect(await handed).toBe("File the countdown as its own task.");
    expect(c.view().draft).toBe("");
    await flush();
    expect(fb.calls.filter((x) => x === "start")).toHaveLength(2);
    expect(c.view().listening).toBe(true);
  });

  it("holds the countdown while waiting for the last words", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship it" });
    fb.emit({ type: "speech-end" });
    const handed = c.handOff();
    await flush();
    fb.emit({ type: "partial", text: "today." });
    advance(20_000);
    expect(sent).toEqual([]);
    fb.emit({ type: "final", text: "" });
    expect(await handed).toBe("Ship it today.");
  });

  it("drops a held push to talk", async () => {
    const ptt = await setup("ptt");
    ptt.c.pttDown();
    await flush();
    const handed = ptt.c.handOff();
    await flush();
    ptt.fb.emit({ type: "final", text: "" });
    await handed;
    expect(ptt.c.view().pttHeld).toBe(false);
    expect(ptt.c.view().listening).toBe(false);
  });
});

describe("releasing the mic to another composer", () => {
  it("keeps the last words and leaves the mic closed once it resolves", async () => {
    const { c, fb } = await setup("speak");
    fb.emit({ type: "partial", text: "What is" });
    const released = c.release();
    await flush();
    fb.emit({ type: "partial", text: "this card?" });
    fb.emit({ type: "final", text: "" });
    expect(await released).toBe("What is this card?");
    await flush();
    expect(fb.calls.filter((x) => x === "start")).toHaveLength(1);
    expect(fb.calls.filter((x) => x === "stop")).toHaveLength(1);
    expect(c.view().listening).toBe(false);
  });
});

describe("one send at a time", () => {
  it("queues a send asked for while one is in flight", async () => {
    const fb = fakeBackend();
    const sent: string[] = [];
    let finish: () => void = () => {};
    const c = new VoiceController({
      backend: fb.backend,
      send: (t) => {
        sent.push(t);
        return new Promise<void>((r) => (finish = r));
      },
      prefs: prefs("send"),
    });
    await c.init();
    c.typed("first");
    c.sendNow();
    c.typed("second");
    c.sendNow();
    expect(sent).toEqual(["first"]);
    finish();
    await flush();
    expect(sent).toEqual(["first", "second"]);
  });

  async function gated(mode: Mode) {
    const fb = fakeBackend();
    const sent: string[] = [];
    const settle: { ok: () => void; fail: (e: unknown) => void } = { ok: () => {}, fail: () => {} };
    const c = new VoiceController({
      backend: fb.backend,
      send: (t) => {
        sent.push(t);
        return new Promise<void>((ok, fail) => Object.assign(settle, { ok, fail }));
      },
      prefs: prefs(mode),
    });
    await c.init();
    return { c, sent, settle };
  }

  it("drops a queued send on a hand-off, so it can't send the next draft", async () => {
    const { c, sent, settle } = await gated("send");
    c.typed("first");
    c.sendNow();
    c.typed("second");
    c.sendNow();
    expect(await c.handOff()).toBe("second");
    c.typed("other project's draft");
    settle.ok();
    await flush();
    expect(sent).toEqual(["first"]);
  });

  it("drops a queued send when the first fails, leaving the words and the error", async () => {
    const { c, sent, settle } = await gated("send");
    c.typed("first");
    c.sendNow();
    c.typed("second");
    c.sendNow();
    settle.fail({ kind: "send", message: "nope" });
    await flush();
    expect(sent).toEqual(["first"]);
    expect(c.view().draft).toBe("first second");
    expect(c.view().problem?.message).toBe("nope");
  });

  it("tells of each send that won't run, and of none that will", async () => {
    const fb = fakeBackend();
    let dropped = 0;
    let waits = false;
    let end!: { ok: () => void; fail: () => void };
    const sent: string[] = [];
    const c = new VoiceController({
      backend: fb.backend,
      send: (t) => (sent.push(t), new Promise<void>((ok, fail) => (end = { ok, fail: () => fail({ kind: "send", message: "nope" }) }))),
      waits: () => waits,
      onSendDropped: () => void dropped++,
      prefs: prefs("send"),
    });
    await c.init();
    const drops = async (f: () => unknown) => {
      const before = dropped;
      await f();
      await flush();
      return dropped - before;
    };
    const press = (words: string) => {
      c.typed(words);
      c.sendNow();
    };

    expect(await drops(() => press("first"))).toBe(0);
    expect(await drops(() => press("queued"))).toBe(0);
    expect(await drops(() => end.ok())).toBe(0);
    expect(sent).toEqual(["first", "queued"]);
    expect(await drops(() => press("behind a failure"))).toBe(0);
    expect(await drops(() => end.fail())).toBe(1);
    expect(await drops(() => press("  "))).toBe(1);
    waits = true;
    expect(await drops(() => press("held"))).toBe(1);
    waits = false;
    expect(await drops(() => c.holdSend())).toBe(1);
    expect(await drops(() => c.handOff())).toBe(1);
    const handing = c.handOff();
    expect(await drops(() => press("during a hand-off"))).toBe(1);
    await handing;
    expect(sent).toEqual(["first", "queued"]);
  });

  it("keeps a send that fails after a hand-off out of the next draft", async () => {
    const { c, settle } = await gated("send");
    c.typed("for project A");
    c.sendNow();
    await c.handOff();
    c.typed("project B's draft");
    settle.fail({ kind: "send", message: "nope" });
    await flush();
    expect(c.view().draft).toBe("project B's draft");
    expect(c.view().problem).toBeNull();
  });

  it("after a hand-off, an old failure neither shows nor blocks the new conversation's queued send", async () => {
    const { c, sent, settle } = await gated("send");
    c.typed("A");
    c.sendNow();
    c.typed("A again");
    c.sendNow();
    settle.fail({ kind: "send", message: "nope" });
    await flush();
    expect(c.view().problem?.kind).toBe("send");
    c.sendNow();
    await c.handOff();
    expect(c.view().problem).toBeNull();
    c.typed("B");
    c.sendNow();
    settle.fail({ kind: "send", message: "A failed again" });
    await flush();
    expect(sent.at(-1)).toBe("B");
    expect(c.view().problem).toBeNull();
  });

  it("doesn't start a second send, or auto-send, while one is in flight", async () => {
    const fb = fakeBackend();
    let now = 1_000_000;
    const sent: string[] = [];
    let finish: () => void = () => {};
    const c = new VoiceController({
      backend: fb.backend,
      send: (t) => {
        sent.push(t);
        return new Promise<void>((r) => (finish = r));
      },
      now: () => now,
      prefs: prefs("speak"),
    });
    await c.init();
    await flush();
    c.typed("first");
    c.sendNow();
    fb.emit({ type: "partial", text: "second" });
    fb.emit({ type: "speech-end" });
    c.sendNow();
    for (let t = 0; t < 20_000; t += 100) {
      now += 100;
      c.tick();
    }
    expect(sent).toEqual(["first"]);
    finish();
    await flush();
    for (let t = 0; t < 20_000; t += 100) {
      now += 100;
      c.tick();
    }
    expect(sent).toEqual(["first", "second"]);
  });
});

describe("Speak in the background", () => {
  const starts = (calls: string[]) => calls.filter((x) => x === "start").length;

  it("counts voice as used once for each time the person asks for it, not each time the mic opens", async () => {
    const counted: string[] = [];
    onUsed((f) => counted.push(f));
    try {
      const { c, fb } = await setup("send");
      c.pickMode("speak");
      await flush();
      c.pickMode("speak");
      for (let i = 0; i < 3; i++) {
        c.setBackground(true);
        await flush();
        c.setBackground(false);
        await flush();
      }
      expect([starts(fb.calls), counted]).toEqual([4, ["voice_used"]]);
      c.setBackground(true);
      await flush();
      c.pickMode("speak");
      c.setBackground(false);
      await flush();
      expect([starts(fb.calls), counted], "picked again while the mic is closed").toEqual([5, ["voice_used"]]);
      c.pickMode("ptt");
      await flush();
      expect(counted).toHaveLength(1);
      for (let i = 0; i < 2; i++) {
        c.pttDown();
        await flush();
        c.pttUp();
        await flush();
      }
      expect(counted).toHaveLength(3);
      // Speak left on when Yoke quit, or picked in another message box, opens the mic by itself.
      await setup("speak");
      expect(counted).toHaveLength(3);
      const refused = await setup("send", { startError: { kind: "mic-denied", message: "Off." } });
      refused.c.pickMode("speak");
      await flush();
      expect(counted).toHaveLength(3);
    } finally {
      onUsed(null);
    }
  });

  it("closes the mic when Yoke loses focus and opens it again on focus", async () => {
    const { c, fb } = await setup("speak");
    expect(starts(fb.calls)).toBe(1);
    c.setBackground(true);
    await flush();
    expect(fb.calls.at(-1)).toBe("stop");
    expect(c.view().listening).toBe(false);
    expect(barState(c.view()).caption).toBe(BACKGROUND);
    c.setBackground(false);
    await flush();
    expect(starts(fb.calls)).toBe(2);
    expect(c.view().listening).toBe(true);
  });

  it("closes the mic on sleep until focus returns", async () => {
    const { c, fb } = await setup("speak");
    fb.emit({ type: "paused", reason: "sleep" });
    await flush();
    expect(fb.calls.at(-1)).toBe("stop");
    expect(c.view().listening).toBe(false);
    c.setBackground(false);
    await flush();
    expect(starts(fb.calls)).toBe(2);
  });

  it("closes the mic on a screen lock until the unlock, whatever focus or a wake say", async () => {
    const { c, fb } = await setup("speak", { inFront: () => true });
    fb.emit({ type: "paused", reason: "lock" });
    await flush();
    expect(fb.calls.at(-1)).toBe("stop");
    c.setBackground(false);
    fb.emit({ type: "resumed", reason: "wake" });
    await flush();
    expect(c.view().listening).toBe(false);
    expect(starts(fb.calls)).toBe(1);
    fb.emit({ type: "resumed", reason: "unlock" });
    await flush();
    expect(c.view().listening).toBe(true);
  });

  it("resumes after a sleep without a lock once the Mac wakes with Yoke still in front", async () => {
    let front = true;
    const { c, fb } = await setup("speak", { inFront: () => front });
    fb.emit({ type: "paused", reason: "sleep" });
    await flush();
    expect(c.view().listening).toBe(false);
    fb.emit({ type: "resumed", reason: "wake" });
    await flush();
    expect(c.view().listening).toBe(true);
    // Woken with another app in front: still paused.
    fb.emit({ type: "paused", reason: "sleep" });
    front = false;
    fb.emit({ type: "resumed", reason: "wake" });
    await flush();
    expect(c.view().listening).toBe(false);
  });

  it("holds the countdown while away, hidden, then waits the full time again once back", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Ship the build tonight." });
    fb.emit({ type: "speech-end" });
    expect(c.view().countdown).not.toBeNull();
    c.setBackground(true);
    await flush();
    expect(c.view().countdown).toBeNull();
    fb.emit({ type: "final", text: "Ship the build tonight." });
    expect(c.view().countdown).toBeNull();
    advance(20_000);
    expect(sent).toEqual([]);
    c.setBackground(false);
    await flush();
    advance(1_000);
    expect(sent).toEqual([]);
    advance(15_000);
    expect(sent).toEqual(["Ship the build tonight."]);
  });

  it("after a long absence, drops a held countdown or send-it and leaves the draft for Send", async () => {
    for (const text of ["Ship the build tonight.", "Ship the memo today. Send it."]) {
      const { c, fb, sent, advance, jump } = await setup("speak");
      fb.emit({ type: "partial", text });
      fb.emit({ type: "speech-end" });
      c.setBackground(true);
      await flush();
      jump(8 * 3_600_000);
      c.setBackground(false);
      await flush();
      // A cough: a segment with no words.
      fb.emit({ type: "speaking", speaking: true });
      fb.emit({ type: "speaking", speaking: false });
      fb.emit({ type: "speech-end" });
      advance(60_000);
      expect(sent).toEqual([]);
      expect(c.view().draft).toBe(text);
      expect(barState(c.view()).hint).toBe("press Send");
    }
  });

  it("holds a spoken send-it while away, said before leaving or in the last words", async () => {
    const before = await setup("speak");
    before.fb.emit({ type: "partial", text: "Ship the memo today. Send it." });
    before.fb.emit({ type: "speech-end" });
    expect(before.fb.logged).toContain("send-command");
    before.c.setBackground(true);
    await flush();
    before.advance(5_000);
    expect(before.sent).toEqual([]);
    before.c.setBackground(false);
    await flush();
    before.advance(900);
    expect(before.sent).toEqual([]);
    before.advance(200);
    expect(before.sent).toEqual(["Ship the memo today."]);

    const flushed = await setup("speak");
    flushed.c.setBackground(true);
    flushed.fb.emit({ type: "partial", text: "Ship the memo today. Send it." });
    flushed.fb.emit({ type: "speech-end" });
    await flush();
    expect(flushed.fb.logged).toContain("send-command");
    flushed.advance(5_000);
    expect(flushed.sent).toEqual([]);
  });

  it("cancels a start still in progress, before it opens the mic", async () => {
    const { c, fb } = await setup("send");
    let release = () => {};
    fb.backend.start = () => {
      fb.calls.push("start");
      return new Promise<string>((r) => (release = () => r("Mic")));
    };
    c.setMode("speak");
    await flush();
    expect(c.view().starting).toBe(true);
    c.setBackground(true);
    expect(fb.calls.at(-1)).toBe("stop");
    release();
    await flush();
  });

  it("leaves push to talk alone", async () => {
    const { c, fb } = await setup("ptt");
    c.setBackground(true);
    c.pttDown();
    await flush();
    expect(fb.calls).toContain("start");
  });
});

describe("answers marked as room conversation", () => {
  it("two within ten minutes while in Speak switch to Push to talk, with a notice until the next mode change", async () => {
    const { c, fb, jump } = await setup("speak");
    c.noteRoomConversation();
    jump(11 * 60_000);
    c.noteRoomConversation();
    expect(c.view().mode).toBe("speak");
    jump(9 * 60_000);
    c.noteRoomConversation();
    await flush();
    expect(c.view().mode).toBe("ptt");
    expect(c.view().listening).toBe(false);
    expect(fb.calls.at(-1)).toBe("stop");
    expect(barState(c.view()).caption).toBe(ROOM_NOTICE);
    c.setMode("speak");
    expect(c.view().notice).toBeNull();
    // Counting starts over after a mode change.
    c.noteRoomConversation();
    expect(c.view().mode).toBe("speak");
  });

  it("are ignored outside Speak", async () => {
    const { c } = await setup("send");
    c.noteRoomConversation();
    c.noteRoomConversation();
    expect(c.view().mode).toBe("send");
    expect(c.view().notice).toBeNull();
  });
});

describe("read-aloud capture pause", () => {
  it("restarts a spoken countdown after playback ends", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    fb.emit({ type: "partial", text: "Please keep this complete spoken request." });
    fb.emit({ type: "speech-end" });
    c.setPlayback(true); await flush();
    advance(20_000); expect(sent).toEqual([]);
    fb.emit({ type: "final", text: "" }); c.setPlayback(false); await flush();
    expect(c.view().countdown).not.toBeNull();
    advance(20_000); expect(sent).toEqual(["Please keep this complete spoken request."]);
    c.destroy();
  });
  it("keeps the draft and rejects playback transcripts until a fresh mic session", async () => {
    const { c, fb, sent, advance } = await setup("speak");
    const playback = (on: boolean) => (c as unknown as { setPlayback?: (active: boolean) => void }).setPlayback?.(on);
    c.typed("Keep this draft.");
    playback(true); await flush();
    fb.emit({ type: "interim", text: "Yoke's reply" });
    fb.emit({ type: "partial", text: "Yoke's reply", voice: { matched: false, score: 0.1 } });
    fb.emit({ type: "speech-end" });
    expect(c.view().held).toBeNull(); expect(c.view().interim).toBe("");
    expect(c.view().draft).toBe("Keep this draft.");
    expect(fb.calls.filter(x => x === "stop")).toHaveLength(1);
    advance(20_000); expect(sent).toEqual([]);
    fb.emit({ type: "final", text: "Yoke’s final echoed reply." });
    expect(c.view().draft).toBe("Keep this draft.");
    playback(false); await flush();
    expect(fb.calls.filter(x => x === "start")).toHaveLength(2);
    expect(c.view().listening).toBe(true);
    fb.emit({ type: "partial", text: "My next words." });
    expect(c.view().draft).toBe("Keep this draft. My next words.");
    c.destroy();
  });
  it("restarts capture after the bounded wait when the stopped backend emits no final", async () => {
    const { c, fb } = await setup("speak");
    vi.useFakeTimers();
    try {
      c.setPlayback(true); await vi.advanceTimersByTimeAsync(0);
      c.setPlayback(false); await vi.advanceTimersByTimeAsync(0);
      expect(fb.calls.filter(x => x === "start")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(FINAL_WAIT_MS - 1);
      expect(fb.calls.filter(x => x === "start")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fb.calls.filter(x => x === "start")).toHaveLength(2);
      expect(c.view().listening).toBe(true);
    } finally { c.destroy(); vi.clearAllTimers(); vi.useRealTimers(); }
  });
  it("keeps the person's Send-mode choice when playback ends", async () => {
    const { c, fb } = await setup("speak");
    const playback = (on: boolean) => (c as unknown as { setPlayback?: (active: boolean) => void }).setPlayback?.(on);
    playback(true); await flush(); fb.emit({ type: "final", text: "" });
    c.setMode("send"); playback(false); await flush();
    expect(c.view().mode).toBe("send"); expect(c.view().listening).toBe(false);
    expect(fb.calls.filter(x => x === "start")).toHaveLength(1);
    c.destroy();
  });
});

it("commits the stopped capture before allowing automatic reply playback", async () => {
  const { c, fb } = await setup("speak");
  fb.emit({ type: "speaking", speaking: true });
  fb.emit({ type: "interim", text: "My trailing words." });
  let ready = false;
  const pending = c.prepareAutomaticReply().then(ok => { ready = ok; });
  await flush();
  expect(fb.calls.at(-1)).toBe("stop");
  expect(ready).toBe(false);
  fb.emit({ type: "partial", text: "My trailing words." });
  fb.emit({ type: "final", text: "My trailing words." });
  await pending;
  expect(ready).toBe(true);
  expect(c.view().draft).toBe("My trailing words.");
  c.setPlayback(true);
  fb.emit({ type: "partial", text: "An echoed reply." });
  expect(c.view().draft).toBe("My trailing words.");
  c.setPlayback(false); c.releaseAutomaticReply(); await flush();
  expect(c.view().listening).toBe(true);
  c.destroy();
});

it("bounds automatic preparation when the stopped capture emits no final", async () => {
  const { c, fb } = await setup("speak");
  vi.useFakeTimers();
  try {
    let ready = false;
    const pending = c.prepareAutomaticReply().then(ok => { ready = ok; });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(FINAL_WAIT_MS);
    await pending;
    expect(ready).toBe(true);
    c.releaseAutomaticReply(); await vi.advanceTimersByTimeAsync(0);
    expect(fb.calls.filter(x => x === "start")).toHaveLength(2);
  } finally { c.destroy(); vi.clearAllTimers(); vi.useRealTimers(); }
});

it("restarts the pending spoken countdown after an automatic reply", async () => {
  const { c, fb, sent, advance } = await setup("speak");
  fb.emit({ type: "partial", text: "Please keep this complete spoken request." });
  fb.emit({ type: "speech-end" });
  expect(c.view().countdown).not.toBeNull();
  const pending = c.prepareAutomaticReply(); await flush();
  fb.emit({ type: "final", text: "" }); await pending;
  c.setPlayback(true); advance(20_000); expect(sent).toEqual([]);
  c.setPlayback(false); c.releaseAutomaticReply(); await flush();
  expect(c.view().countdown).not.toBeNull();
  advance(20_000); expect(sent).toEqual(["Please keep this complete spoken request."]);
  c.destroy();
});
