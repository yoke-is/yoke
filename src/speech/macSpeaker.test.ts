import { describe, expect, it, vi } from "vitest";
import { chargeMeter, macSpeaker } from "./macSpeaker";

type Handler = (e: { payload: unknown }) => void;

function rig(reply: (cmd: string, args: Record<string, unknown>) => unknown = () => null) {
  const calls: [string, Record<string, unknown>][] = [];
  const handlers = new Map<string, Handler>();
  const call = (async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push([cmd, args]);
    return reply(cmd, args);
  }) as <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  const listen = (async (name: string, fn: Handler) => {
    handlers.set(name, fn);
    return () => void handlers.delete(name);
  }) as <T>(name: string, fn: (e: { payload: T }) => void) => Promise<() => void>;
  const fire = (name: string, payload: unknown) => handlers.get(name)?.({ payload });
  return { calls, call, listen, fire };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const handlers = () => ({ word: vi.fn(), done: vi.fn(), error: vi.fn() });

describe("macSpeaker", () => {
  it("speaks through tts_speak and routes its own events", async () => {
    const r = rig();
    const s = macSpeaker(r.call, r.listen);
    const on = handlers();
    s.speak({ text: "Hello there.", voice: null, rate: 1.25, reply: "p:t#0", last: true }, on);
    await flush();
    const [cmd, args] = r.calls[0];
    expect(cmd).toBe("tts_speak");
    expect(args).toMatchObject({ text: "Hello there.", voice: null, rate: 1.25, replyKey: "p:t#0", last: true });
    const id = args.id as string;
    r.fire("tts_word", { id: "someone-else", start: 0, len: 5 });
    r.fire("tts_word", { id, start: 6, len: 5 });
    expect(on.word).toHaveBeenCalledTimes(1);
    expect(on.word).toHaveBeenCalledWith(6, 5);
    r.fire("tts_done", { id });
    expect(on.done).toHaveBeenCalledTimes(1);
  });

  it("previews a voice through tts_preview, only after a stop it sent has been answered", async () => {
    let answerStop = () => {};
    const r = rig((cmd) => (cmd === "tts_stop" ? new Promise<void>((ok) => (answerStop = ok)) : null));
    const s = macSpeaker(r.call, r.listen);
    const on = handlers();
    s.speak({ text: "One.", voice: null, rate: 1, reply: "a", last: false }, on);
    await flush();
    const id = r.calls[0][1].id;
    s.stop();
    const previewed = s.preview("dan", 1.5);
    await flush();
    // A preview sent first could be silenced by the stop before it.
    expect(r.calls.map(([cmd]) => cmd)).toEqual(["tts_speak", "tts_stop"]);
    answerStop();
    await previewed;
    expect(r.calls.at(-1)).toEqual(["tts_preview", { voice: "dan", rate: 1.5 }]);
    r.fire("tts_done", { id });
    expect(on.done).not.toHaveBeenCalled();
  });

  it("previews at once when nothing was stopped", async () => {
    const r = rig();
    await macSpeaker(r.call, r.listen).preview(null, 1);
    expect(r.calls).toEqual([["tts_preview", { voice: null, rate: 1 }]]);
  });

  it("drops a preview when a reading starts while its stop is being answered", async () => {
    let answerStop = () => {};
    const r = rig((cmd) => (cmd === "tts_stop" ? new Promise<void>((ok) => (answerStop = ok)) : null));
    const s = macSpeaker(r.call, r.listen);
    s.stop();
    const previewed = s.preview("dan", 1);
    s.speak({ text: "Read me.", voice: null, rate: 1, reply: "b", last: true }, handlers());
    await flush();
    answerStop();
    await previewed;
    expect(r.calls.map(([cmd]) => cmd)).toEqual(["tts_stop", "tts_speak"]);
  });

  it("rejects a refused preview with the core's message", async () => {
    const r = rig((cmd) => {
      if (cmd === "tts_preview") throw { kind: "too_many_previews", message: "That's a lot of previews. Try again in a minute." };
      return null;
    });
    await expect(macSpeaker(r.call, r.listen).preview(null, 1)).rejects.toThrow("That's a lot of previews. Try again in a minute.");
  });

  it("drops events for an utterance it stopped or replaced", async () => {
    const r = rig();
    const s = macSpeaker(r.call, r.listen);
    const first = handlers();
    s.speak({ text: "One.", voice: null, rate: 1, reply: "a", last: false }, first);
    await flush();
    const firstId = r.calls[0][1].id;
    const second = handlers();
    s.speak({ text: "Two.", voice: null, rate: 1, reply: "a", last: true }, second);
    await flush();
    r.fire("tts_done", { id: firstId });
    expect(first.done).not.toHaveBeenCalled();
    s.stop();
    await flush();
    expect(r.calls.at(-1)?.[0]).toBe("tts_stop");
    r.fire("tts_done", { id: r.calls[1][1].id });
    expect(second.done).not.toHaveBeenCalled();
  });

  it("never sends tts_speak for an utterance stopped while listeners were being set up", async () => {
    const r = rig();
    const s = macSpeaker(r.call, r.listen);
    s.speak({ text: "One.", voice: null, rate: 1, reply: "a", last: true }, handlers());
    s.stop();
    await flush();
    expect(r.calls.map(([cmd]) => cmd)).toEqual(["tts_stop"]);
  });

  it("tries listening again after a failed subscription", async () => {
    const r = rig();
    let fail = true;
    const listen = (async (name: string, fn: Handler) => {
      if (fail) throw new Error("no events");
      return r.listen(name, fn as never);
    }) as typeof r.listen;
    const s = macSpeaker(r.call, listen);
    const first = handlers();
    s.speak({ text: "One.", voice: null, rate: 1, reply: "a", last: true }, first);
    await flush();
    expect(first.error).toHaveBeenCalledWith("no events");
    fail = false;
    const second = handlers();
    s.speak({ text: "Two.", voice: null, rate: 1, reply: "a", last: true }, second);
    await flush();
    expect(r.calls.map(([cmd]) => cmd)).toEqual(["tts_speak"]);
    r.fire("tts_done", { id: r.calls[0][1].id });
    expect(second.done).toHaveBeenCalled();
  });

  it("reports tts_error and a refused tts_speak as errors", async () => {
    const r = rig((cmd) => {
      if (cmd === "tts_speak") throw { message: "AI Enabled is off on this Mac." };
      return null;
    });
    const s = macSpeaker(r.call, r.listen);
    const on = handlers();
    s.speak({ text: "One.", voice: null, rate: 1, reply: "a", last: true }, on);
    await flush();
    expect(on.error).toHaveBeenCalledWith("AI Enabled is off on this Mac.");

    const ok = rig();
    const s2 = macSpeaker(ok.call, ok.listen);
    const on2 = handlers();
    s2.speak({ text: "One.", voice: null, rate: 1, reply: "a", last: true }, on2);
    await flush();
    ok.fire("tts_error", { id: ok.calls[0][1].id, message: "No voice" });
    expect(on2.error).toHaveBeenCalledWith("No voice");
  });
});

describe("chargeMeter", () => {
  it("charges the reply's spoken length through tts_charge", async () => {
    const r = rig(() => ({ status: "ok", balance_units: 5 }));
    const reply = await chargeMeter(r.call).authorize({ speaker: "mac", operation: "read_reply", chars: 1234, reply: "p:t#0" });
    expect(reply).toEqual({ ok: true });
    expect(r.calls).toEqual([["tts_charge", { replyKey: "p:t#0", chars: 1234 }]]);
  });

  it.each(["ai_off", "no_credits", "unavailable", "too_long"] as const)("passes on a %s refusal", async (status) => {
    const r = rig(() => ({ status }));
    expect(await chargeMeter(r.call).authorize({ speaker: "mac", operation: "read_reply", chars: 1, reply: "a" })).toEqual({ ok: false, reason: status });
  });

  it("passes on the stop's refusal with its words", async () => {
    const message = "Everything is stopped. Resume to read a reply aloud.";
    const r = rig(() => Promise.reject({ kind: "stopped", message }));
    expect(await chargeMeter(r.call).authorize({ speaker: "mac", operation: "read_reply", chars: 1, reply: "a" })).toEqual({ ok: false, reason: "stopped", notice: message });
  });

  it("reads an unknown answer as unavailable, never as charged", async () => {
    const r = rig(() => ({ status: "something_new" }));
    expect(await chargeMeter(r.call).authorize({ speaker: "mac", operation: "read_reply", chars: 1, reply: "a" })).toEqual({ ok: false, reason: "unavailable" });
  });
});
it('routes only the current utterance measured audio level', async () => {
  const r = rig(), speaker = macSpeaker(r.call, r.listen), on = { ...handlers(), level: vi.fn() };
  speaker.speak({ text: 'Measured.', voice: null, rate: 1, reply: 'a', last: true }, on); await flush();
  const id = r.calls[0][1].id;
  r.fire('tts_level', { id: 'old', level: .9 }); r.fire('tts_level', { id, level: .35 });
  expect(on.level).toHaveBeenCalledExactlyOnceWith(.35);
  speaker.stop(); r.fire('tts_level', { id, level: .8 }); expect(on.level).toHaveBeenCalledTimes(1);
});
