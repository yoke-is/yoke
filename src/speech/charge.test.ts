// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { AI_OFF_NOTICE, CREDITS_UNREADABLE_NOTICE, NO_CREDITS_NOTICE } from "../aiSettings";
import { PLAY_FAILED_NOTICE, TOO_LONG_NOTICE, playbackNotice, spokenLength, startReply } from "./charge";

type Seen = { cmd: string; args?: Record<string, unknown> };

/** Stands in for the core's tts_charge, which asks the relay; answers in turn. */
function fakeRelay(...answers: (unknown | Error)[]) {
  const seen: Seen[] = [];
  const call = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    seen.push({ cmd, args });
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return answer as T;
  };
  return { call, seen };
}

const paid = { status: "ok", balance_units: 99_000_000 };

function speaker() {
  const spoken: string[] = [];
  return { spoken, speak: async (paragraphs: string[]) => { for (const p of paragraphs) spoken.push(p); } };
}

describe("spokenLength", () => {
  it("counts Unicode code points, not UTF-16 units", () => {
    expect(spokenLength(["café 👋"])).toBe(6);
    expect(spokenLength(["ab", "cde"])).toBe(5);
  });
});

describe("startReply", () => {
  it("charges once per start of playback, for every paragraph's characters together", async () => {
    const relay = fakeRelay(paid);
    const out = speaker();
    const result = await startReply(relay.call, "reply-1", ["First paragraph.", "Second one."], out.speak);
    expect(result).toEqual({ played: true });
    expect(relay.seen).toEqual([{ cmd: "tts_charge", args: { replyKey: "reply-1", chars: 27 } }]);
    expect(out.spoken).toEqual(["First paragraph.", "Second one."]);
  });

  it("charges again when the same reply is started again", async () => {
    const relay = fakeRelay(paid);
    const out = speaker();
    await startReply(relay.call, "reply-1", ["Hello."], out.speak);
    await startReply(relay.call, "reply-1", ["Hello."], out.speak);
    expect(relay.seen.filter((s) => s.cmd === "tts_charge")).toHaveLength(2);
  });

  it("shows the no-credits notice with Open Settings and doesn't play", async () => {
    const relay = fakeRelay({ status: "no_credits" });
    const out = speaker();
    const result = await startReply(relay.call, "reply-1", ["Hello."], out.speak);
    expect(result).toEqual({ played: false, notice: NO_CREDITS_NOTICE, settings: true });
    expect(out.spoken).toEqual([]);
  });

  it("shows the AI Enabled notice with Open Settings and doesn't play", async () => {
    const relay = fakeRelay({ status: "ai_off" });
    const out = speaker();
    expect(await startReply(relay.call, "reply-1", ["Hello."], out.speak)).toEqual({ played: false, notice: AI_OFF_NOTICE, settings: true });
    expect(out.spoken).toEqual([]);
  });

  it("says the credits can't be read when the relay can't be reached or the call fails", async () => {
    for (const answer of [{ status: "unavailable" }, new Error("boom"), { status: "surprise" }]) {
      const out = speaker();
      expect(await startReply(fakeRelay(answer).call, "r", ["Hello."], out.speak)).toEqual({ played: false, notice: CREDITS_UNREADABLE_NOTICE, settings: false });
      expect(out.spoken).toEqual([]);
    }
  });

  it("passes on the global stop's own words", async () => {
    const stopped = Object.assign(new Error("stopped"), { kind: "stopped", message: "Everything is stopped. Resume to read a reply aloud." });
    const out = speaker();
    expect(await startReply(fakeRelay(stopped).call, "r", ["Hello."], out.speak))
      .toEqual({ played: false, notice: "Everything is stopped. Resume to read a reply aloud.", settings: false });
  });

  it("charges nothing and plays nothing for a reply with nothing to say", async () => {
    const relay = fakeRelay(paid);
    const out = speaker();
    expect(await startReply(relay.call, "r", ["", ""], out.speak)).toEqual({ played: false });
    expect(relay.seen).toEqual([]);
  });

  it("charges once when the same reply is pressed again while its charge is in flight", async () => {
    let answer!: (v: unknown) => void;
    const seen: string[] = [];
    const call = <T,>(cmd: string) => { seen.push(cmd); return new Promise<T>((r) => { answer = r as (v: unknown) => void; }); };
    const out = speaker();
    const first = startReply(call, "reply-1", ["Hello."], out.speak);
    expect(await startReply(call, "reply-1", ["Hello."], out.speak)).toEqual({ played: false });
    answer(paid);
    expect(await first).toEqual({ played: true });
    expect(seen).toEqual(["tts_charge"]);
    expect(out.spoken).toEqual(["Hello."]);
  });

  it("says a reply is too long when it is over the most one charge covers", async () => {
    const out = speaker();
    expect(await startReply(fakeRelay({ status: "too_long" }).call, "r", ["Hello."], out.speak))
      .toEqual({ played: false, notice: TOO_LONG_NOTICE, settings: false });
    expect(out.spoken).toEqual([]);
  });

  it("ignores a press while the reply is playing, and charges a start after it finished", async () => {
    const relay = fakeRelay(paid);
    let finish!: () => void;
    const playing = startReply(relay.call, "reply-1", ["Hello."], () => new Promise<void>((r) => { finish = r; }));
    await Promise.resolve(); await Promise.resolve();
    expect(await startReply(relay.call, "reply-1", ["Hello."], async () => {})).toEqual({ played: false });
    finish();
    expect(await playing).toEqual({ played: true });
    expect(await startReply(relay.call, "reply-1", ["Hello."], async () => {})).toEqual({ played: true });
    expect(relay.seen).toHaveLength(2);
  });

  it("lets a reply start again after a refused or failed charge", async () => {
    const relay = fakeRelay({ status: "no_credits" }, new Error("offline"), paid);
    for (const played of [false, false, true]) {
      expect((await startReply(relay.call, "reply-1", ["Hello."], async () => {})).played).toBe(played);
    }
  });

  it("says so when a charged reply fails to play", async () => {
    const result = await startReply(fakeRelay(paid).call, "r", ["Hello."], async () => { throw new Error("engine"); });
    expect(result).toEqual({ played: false, notice: PLAY_FAILED_NOTICE, settings: false });
  });

  it("reuses the Credits settings' texts", () => {
    expect(NO_CREDITS_NOTICE).toBe("Credit-based AI is paused: no credits left. It resumes when credits are added.");
    expect(AI_OFF_NOTICE).toBe("AI Enabled is off on this Mac.");
    expect(CREDITS_UNREADABLE_NOTICE).toBe("Can't read your credits. Try again shortly.");
  });
});

describe("playbackNotice", () => {
  it("shows the text with Open Settings when Settings can fix it", () => {
    let opened = 0;
    const el = playbackNotice({ played: false, notice: NO_CREDITS_NOTICE, settings: true }, () => opened++)!;
    expect(el.textContent).toContain(NO_CREDITS_NOTICE);
    const button = el.querySelector("button")!;
    expect(button.textContent).toBe("Open Settings");
    button.click();
    expect(opened).toBe(1);
  });

  it("shows only the text otherwise, and nothing after a played reply", () => {
    const el = playbackNotice({ played: false, notice: CREDITS_UNREADABLE_NOTICE, settings: false }, () => {})!;
    expect(el.querySelector("button")).toBeNull();
    expect(el.getAttribute("role")).toBe("status");
    expect(playbackNotice({ played: true }, () => {})).toBeNull();
  });
});
