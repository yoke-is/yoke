import { afterEach, describe, expect, it, vi } from "vitest";
import { onCalled } from "../called";

const native = vi.hoisted(() => ({ calls: [] as string[], handlers: new Set<(e: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (cmd: string) => (native.calls.push(cmd), "Mic") }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async (_: string, cb: (e: { payload: unknown }) => void) => (native.handlers.add(cb), () => native.handlers.delete(cb)) }));

import { SEND_FAILED, tauriVoiceBackend, toVoiceError, type VoiceEvent } from "./backend";

describe("toVoiceError", () => {
  it("keeps a voice error, an Error's message and a plain string", () => {
    expect(toVoiceError({ kind: "mic-denied", message: "Off." })).toEqual({ kind: "mic-denied", message: "Off." });
    expect(toVoiceError(new TypeError("Failed to fetch")).message).toBe("Failed to fetch");
    expect(toVoiceError("chat_send timed out").message).toBe("chat_send timed out");
    expect(toVoiceError({ message: "From a command." })).toEqual({ kind: "failed", message: "From a command." });
  });

  it("says something readable when there is nothing to show", () => {
    for (const e of [undefined, null, "", "  ", new Error(""), { kind: "x", message: "" }]) {
      expect(toVoiceError(e).message).toBe("It didn't work.");
    }
    for (const e of [undefined, "  ", new Error(""), { message: "" }, { message: 42 }]) {
      expect(toVoiceError(e, SEND_FAILED)).toEqual({ kind: "failed", message: SEND_FAILED });
    }
  });
});

describe("one mic between two message boxes", () => {
  afterEach(() => { vi.useRealTimers(); onCalled(null); native.calls.length = 0; native.handlers.clear(); });
  const emit = (e: VoiceEvent) => { for (const cb of [...native.handlers]) cb({ payload: e }); };
  const box = async () => {
    const heard: string[] = [];
    const mic = tauriVoiceBackend();
    const unlisten = await mic.onEvent((e) => heard.push(e.type === "partial" || e.type === "final" ? `${e.type} ${e.text}` : e.type));
    return { mic, heard, unlisten };
  };

  it("lets the second open it only once the first has its last words, which go to the first alone", async () => {
    const [chat, card] = [await box(), await box()];
    const heard: string[] = [];
    onCalled((cmd) => heard.push(cmd));
    await chat.mic.start();
    emit({ type: "partial", text: "hello" });
    await chat.mic.stop();
    const opened = card.mic.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(native.calls).toEqual(["voice_start", "voice_stop"]);
    emit({ type: "final", text: "hello" });
    await opened;
    expect(native.calls).toEqual(["voice_start", "voice_stop", "voice_start"]);
    expect(heard, "each mic that opened is heard of once").toEqual(["voice_start", "voice_stop", "voice_start"]);
    emit({ type: "partial", text: "for the card" });
    // Locking the screen is news to both.
    emit({ type: "paused", reason: "lock" });
    expect(chat.heard).toEqual(["partial hello", "final hello", "paused"]);
    expect(card.heard).toEqual(["partial for the card", "paused"]);
    await card.mic.stop();
    emit({ type: "final", text: "" });
  });

  it("doesn't close another box's mic, and a start given up while it waited never opens it", async () => {
    const [chat, card] = [await box(), await box()];
    await chat.mic.start();
    const heard: string[] = [];
    onCalled((cmd) => heard.push(cmd));
    const waiting = card.mic.start().then(() => "opened", (e) => e.kind);
    await card.mic.stop();
    expect(native.calls).toEqual(["voice_start"]);
    await chat.mic.stop();
    emit({ type: "final", text: "" });
    expect(await waiting).toBe("cancelled");
    expect(native.calls).toEqual(["voice_start", "voice_stop"]);
    expect(heard, "a mic that never opened isn't heard of").toEqual(["voice_stop"]);
  });

  it("says the mic is in use when the other box never lets go", async () => {
    vi.useFakeTimers();
    const [chat, card] = [await box(), await box()];
    await chat.mic.start();
    const waiting = card.mic.start().then(() => "opened", (e) => e.kind);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await waiting).toBe("busy");
    await chat.mic.stop();
    emit({ type: "final", text: "" });
  });
});
