// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn(async (..._a: unknown[]) => null as unknown);
vi.mock("./app", () => ({ call, render: vi.fn() }));

const mac = [
  { id: "sam", name: "Samantha", language: "en-US", quality: "default", gender: "female" },
  { id: "dan", name: "Daniel", language: "en-GB", quality: "default", gender: "male" },
];
// A per-agent voice and speed saved by an earlier version, which nothing can show or clear now.
const saved = { voices: { system: { default: "sam", agents: { "p/app": "dan" } } }, speed: { default: 1.25, agents: { "p/app": 1.5 } } };
const reads = (cmd: string) => call.mock.calls.filter((c) => c[0] === cmd).length;

describe("loading the read-aloud voices", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("shares one load between calls made while it runs", async () => {
    call.mockImplementation(async (...a: unknown[]) => (a[0] === "tts_voices" ? mac : a[0] === "voices_get" ? saved : null));
    const m = await import("./voices");
    await Promise.all([m.ensureVoices(), m.ensureVoices()]);
    expect([reads("voices_get"), reads("tts_voices")]).toEqual([1, 1]);
  });

  it("loads once, and reads every agent with the default voice and speed, never an old per-agent one", async () => {
    call.mockImplementation(async (...a: unknown[]) => (a[0] === "tts_voices" ? mac : a[0] === "voices_get" ? saved : null));
    const m = await import("./voices");
    await m.ensureVoices();
    await m.ensureVoices();
    expect(reads("voices_get")).toBe(1);
    expect(m.readAloudVoice()).toEqual({ voice: "sam", rate: 1.25 });
  });

  it("doesn't retry a failed load on every call, but does a minute later", async () => {
    let fail = true;
    call.mockImplementation(async (...a: unknown[]) => {
      if (a[0] === "tts_voices") {
        if (fail) throw { kind: "failed", message: "busy" };
        return mac;
      }
      return a[0] === "voices_get" ? saved : null;
    });
    const m = await import("./voices");
    await m.ensureVoices();
    await m.ensureVoices();
    expect(reads("tts_voices")).toBe(1);
    expect(m.voices.list).toBeNull();
    fail = false;
    await m.ensureVoices(Date.now() + 61_000);
    expect(m.voices.list?.map((v) => v.id)).toEqual(["sam", "dan"]);
  });

  it("reads with the saved speed while the Mac's voices can't be read", async () => {
    call.mockImplementation(async (...a: unknown[]) => {
      if (a[0] === "tts_voices") throw { kind: "failed", message: "busy" };
      return a[0] === "voices_get" ? saved : null;
    });
    const m = await import("./voices");
    await m.ensureVoices();
    expect(m.readAloudVoice().rate).toBe(1.25);
  });

  it("retries only the saved choices when only they failed", async () => {
    let fail = true;
    call.mockImplementation(async (...a: unknown[]) => {
      if (a[0] === "voices_get") {
        if (fail) throw { kind: "failed", message: "busy" };
        return saved;
      }
      return a[0] === "tts_voices" ? mac : null;
    });
    const m = await import("./voices");
    await m.ensureVoices();
    await m.ensureVoices();
    expect(reads("voices_get")).toBe(1);
    expect(m.voices.choices).toBeNull();
    fail = false;
    await m.ensureVoices(Date.now() + 61_000);
    expect(m.voices.choices).not.toBeNull();
    expect(reads("tts_voices")).toBe(1);
  });
});
