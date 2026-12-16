import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GOOGLE_VOICES, googleChunks, googleSpeech, mapGoogleWords, SpeechFailure, type SpeechEvent } from "../src/googleTts";
import { mp3DurationMs } from "../src/mp3Duration";

// Ten MPEG-1 Layer III frames, 128 kbps / 44.1 kHz: 261 ms including padding.
function mp3(frames = 10, header = [0xff, 0xfb, 0x90, 0]) {
  const size = header[1] === 0xfb ? 417 : 208;
  const bytes = new Uint8Array(size * frames);
  for (let i = 0; i < frames; i++) bytes.set(header, i * size);
  return bytes;
}
const audio = btoa(String.fromCharCode(...mp3()));
const key = "fake-google-key-never-a-real-secret";
const voice = GOOGLE_VOICES[0].id;
async function collect(text = "Hello world", id = voice, settings = { GOOGLE_TTS_API_KEY: key }) {
  const events: SpeechEvent[] = [];
  for await (const event of googleSpeech(text, id, settings)) events.push(event);
  return events;
}
function respond(data: unknown, status = 200) {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(data), { status }));
}
const success = { audioContent: audio, timepoints: [{ markName: "w0", timeSeconds: 0 }, { markName: "w1", timeSeconds: 0.12 }] };
beforeEach(() => { vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unmocked fetch blocked")); });
afterEach(() => vi.restoreAllMocks());

it("curates twenty unique Neural2 voices across four English accents, balanced by gender", () => {
  expect(GOOGLE_VOICES).toHaveLength(20);
  expect(new Set(GOOGLE_VOICES.map(v => v.id)).size).toBe(20);
  expect(new Set(GOOGLE_VOICES.map(v => v.locale))).toEqual(new Set(["en-US", "en-GB", "en-AU", "en-IN"]));
  expect(GOOGLE_VOICES.filter(v => v.gender === "female")).toHaveLength(10);
  expect(GOOGLE_VOICES.every(v => v.timing === "word" && v.provider_voice_id.includes("Neural2"))).toBe(true);
});
it("escapes XML metacharacters, preserves literal markup and UTF-16 offsets", () => {
  const text = '😀 & <audio src="evil"> \'test\'';
  const [chunk] = googleChunks(text);
  expect(chunk.ssml).toBe('<speak><mark name="w0"/>😀 <mark name="w1"/>&amp; <mark name="w2"/>&lt;audio <mark name="w3"/>src=&quot;evil&quot;&gt; <mark name="w4"/>&apos;test&apos;</speak>');
  expect(chunk.words.map(w => text.slice(w.start, w.end))).toEqual(["😀", "&", "<audio", 'src="evil">', "'test'"]);
  expect(chunk.words[1].start).toBe(3);
  expect(chunk.chars_billed).toBe([...chunk.ssml.replace(/<mark name="w\d+"\/>/g, "")].length);
});
it.each(["", " \n ", "x".repeat(1001), "hello\u0000", "\ud800"])('refuses invalid text %#', text => {
  expect(() => googleChunks(text)).toThrow("invalid_text");
});
it.each(["a ".repeat(500), "&".repeat(1000), "𐐀".repeat(1000), "hi\n\n".repeat(250)])("bounds marked SSML bytes without losing or overlapping words %#", text => {
  const chunks = googleChunks(text);
  expect(chunks.every(c => new TextEncoder().encode(c.ssml).length <= 5000)).toBe(true);
  const words = chunks.flatMap(c => c.words);
  expect(words.map(w => text.slice(w.start, w.end)).join("")).toBe(text.replace(/\s/g, ""));
  expect(new Set(words.map(w => w.mark)).size).toBe(words.length);
  expect(words.every((w, i) => w.end > w.start && (i === 0 || w.start >= words[i - 1].end))).toBe(true);
  expect(words.every(w => !/^[\uDC00-\uDFFF]/u.test(text.slice(w.start, w.end)))).toBe(true);
});
it("maps names rather than response order and ends the final word at the measured MP3 end", () => {
  const [chunk] = googleChunks("😀 world");
  expect(mapGoogleWords(chunk, [{ markName: "w1", timeSeconds: 0.12 }, { markName: "w0", timeSeconds: 0 }], 261)).toEqual([
    { start_ms: 0, end_ms: 120, text_start: 0, text_end: 2 }, { start_ms: 120, end_ms: 261, text_start: 3, text_end: 8 },
  ]);
});
it.each([
  [], [{ markName: "w0", timeSeconds: 0 }, { markName: "w0", timeSeconds: 0.1 }],
  [{ markName: "w0", timeSeconds: 0.2 }, { markName: "w1", timeSeconds: 0.1 }],
  [{ markName: "w0", timeSeconds: -1 }, { markName: "w1", timeSeconds: 0.1 }],
  [{ markName: "w0", timeSeconds: 0 }, { markName: "w1", timeSeconds: 1 }],
  [{ markName: "w0", timeSeconds: 0 }, { markName: "other", timeSeconds: 0.1 }],
  [{ markName: "w0", timeSeconds: NaN }, { markName: "w1", timeSeconds: 0.1 }],
].map(points => ({ points })))("refuses missing, duplicate, unknown, invalid or reversed marks %#", ({ points }) => {
  expect(() => mapGoogleWords(googleChunks("hello world")[0], points, 261)).toThrow("speech_alignment_failed");
});
it("measures MPEG-1/MPEG-2 frame duration and skips ID3 metadata", () => {
  expect(mp3DurationMs(mp3())).toBe(261);
  expect(mp3DurationMs(mp3(10, [0xff, 0xf3, 0x80, 0]))).toBe(261);
  const tagged = new Uint8Array(10 + mp3().length + 128);
  tagged.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]); tagged.set(mp3(), 10);
  tagged.set([0x54, 0x41, 0x47], 10 + mp3().length);
  expect(mp3DurationMs(tagged)).toBe(261);
});
it.each([new Uint8Array(), mp3().slice(0, -1), new Uint8Array([1, 2, 3, 4]), new Uint8Array([255, 251, 240, 0])])("refuses invalid MP3 %#", bytes => {
  expect(() => mp3DurationMs(bytes)).toThrow("invalid_mp3");
});
it("requests v1beta1, API-key header, MP3 and SSML marks; emits the neutral event contract", async () => {
  let payload: unknown;
  vi.mocked(fetch).mockImplementationOnce(async (url, init) => {
    expect(url).toBe("https://texttospeech.googleapis.com/v1beta1/text:synthesize");
    expect(init?.method).toBe("POST");
    expect(new Request(url, init).redirect).toBe("manual");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe(key);
    payload = JSON.parse(String(init?.body));
    return Response.json(success);
  });
  const events = await collect();
  expect(payload).toEqual({ input: { ssml: '<speak><mark name="w0"/>Hello <mark name="w1"/>world</speak>' },
    voice: { languageCode: "en-US", name: "en-US-Neural2-C" }, audioConfig: { audioEncoding: "MP3" }, enableTimePointing: ["SSML_MARK"] });
  expect(events).toEqual([{ type: "audio", mp3_b64: audio }, { type: "words", words: [
    { start_ms: 0, end_ms: 120, text_start: 0, text_end: 5 }, { start_ms: 120, end_ms: 261, text_start: 6, text_end: 11 },
  ] }, { type: "done", chars_billed: 26 }]);
  expect(JSON.stringify(events)).not.toContain(key);
});
it("refuses a missing secret and a non-catalogue voice without contacting Google", async () => {
  await expect(collect("hello", voice, { GOOGLE_TTS_API_KEY: "" })).rejects.toThrow("speech_unavailable");
  await expect(collect("hello", "en-US-Chirp3-HD-Leda")).rejects.toThrow("invalid_voice");
});
it.each([401, 403, 429, 500, 302])("sanitizes provider HTTP %i without leaking its body", async status => {
  respond({ error: `${key} secret reply` }, status);
  await expect(collect()).rejects.toEqual(new SpeechFailure("speech_provider_failed"));
});
it("refuses Google's 307 without making another provider request", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, {
    status: 307, headers: { location: "https://redirect.test/tts" },
  }));
  await expect(collect()).rejects.toEqual(new SpeechFailure("speech_provider_failed"));
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each([null, {}, { audioContent: "bad" }, { ...success, audioContent: "eA==" }, { ...success, timepoints: [] }])("rejects malformed audio/alignment before emitting %#", async data => {
  respond(data);
  await expect(collect()).rejects.toBeInstanceOf(SpeechFailure);
});
it("sanitizes transport failures", async () => {
  vi.mocked(fetch).mockRejectedValueOnce(new Error(`network ${key}`));
  await expect(collect()).rejects.toEqual(new SpeechFailure("speech_provider_failed"));
});
it("does not emit completion after cancellation between events", async () => {
  respond(success);
  const abort = new AbortController();
  const stream = googleSpeech("Hello world", voice, { GOOGLE_TTS_API_KEY: key }, abort.signal);
  expect((await stream.next()).value?.type).toBe("audio");
  abort.abort();
  await expect(stream.next()).rejects.toEqual(new SpeechFailure("speech_provider_failed"));
});
it("streams multiple clips in order, using global text offsets and clip-local timings", async () => {
  const text = "a ".repeat(500);
  const chunks = googleChunks(text);
  expect(chunks.length).toBeGreaterThan(1);
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    const ssml = JSON.parse(String(init?.body)).input.ssml as string;
    const names = [...ssml.matchAll(/name="(w\d+)"/g)].map(m => m[1]);
    return Response.json({ audioContent: btoa(String.fromCharCode(...mp3(30))), timepoints: names.map((markName, i) => ({ markName, timeSeconds: i * 0.002 })) });
  });
  const events = await collect(text);
  expect(events.map(e => e.type)).toEqual(chunks.flatMap(() => ["audio", "words"]).concat("done"));
  expect(events.filter(e => e.type === "words").flatMap(e => e.words).map(w => text.slice(w.text_start, w.text_end))).toHaveLength(500);
  expect(events.at(-1)).toEqual({ type: "done", chars_billed: chunks.reduce((n, c) => n + c.chars_billed, 0) });
  expect(fetch).toHaveBeenCalledTimes(chunks.length);
});
it("splits paragraphs before requesting Google and never sends a whitespace-only clip", () => {
  expect(googleChunks("Hello\n\nworld")).toHaveLength(2);
  for (let n = 0; n < 100; n++) expect(googleChunks("a ".repeat(450) + " ".repeat(n)).every(c => c.words.length > 0)).toBe(true);
});
it("fails after an early clip without a completion or a second clip's audio", async () => {
  const text = "hello\n\nworld";
  respond({ audioContent: audio, timepoints: [{ markName: "w0", timeSeconds: 0 }] });
  respond({ error: "private upstream body" }, 500);
  const seen: SpeechEvent[] = [];
  await expect((async () => { for await (const e of googleSpeech(text, voice, { GOOGLE_TTS_API_KEY: key })) seen.push(e); })()).rejects.toThrow("speech_provider_failed");
  expect(seen.map(e => e.type)).toEqual(["audio", "words"]);
});
it("rejects oversized provider bodies and malformed JSON", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response("x".repeat(4 * 1024 * 1024 + 1)));
  await expect(collect()).rejects.toThrow("speech_provider_failed");
  vi.mocked(fetch).mockResolvedValueOnce(new Response("{not json"));
  await expect(collect()).rejects.toThrow("speech_provider_failed");
});
it("aborts before a call and between clips without another provider request", async () => {
  const aborted = new AbortController(); aborted.abort();
  const early = googleSpeech("hello", voice, { GOOGLE_TTS_API_KEY: key }, aborted.signal);
  await expect(early.next()).rejects.toThrow("speech_provider_failed");
  expect(fetch).not.toHaveBeenCalled();
  respond({ audioContent: audio, timepoints: [{ markName: "w0", timeSeconds: 0 }] });
  const abort = new AbortController();
  const stream = googleSpeech("hello\n\nworld", voice, { GOOGLE_TTS_API_KEY: key }, abort.signal);
  await stream.next(); await stream.next(); abort.abort();
  await expect(stream.next()).rejects.toThrow("speech_provider_failed");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("sets a finite deadline and converts an aborted fetch to a sanitized provider error", async () => {
  vi.mocked(fetch).mockImplementationOnce(async (_url, init) => {
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    throw new DOMException("fake key or text", "TimeoutError");
  });
  await expect(collect()).rejects.toEqual(new SpeechFailure("speech_provider_failed"));
});
it("measures a valid locally encoded MP3 fixture against ffprobe's duration", async () => {
  const fixture = JSON.parse((await import("./fixtures/google-silence.json?raw")).default);
  const bytes = Uint8Array.from(atob(fixture.audioContent), c => c.charCodeAt(0));
  expect(mp3DurationMs(bytes)).toBe(fixture.duration_ms);
  respond({ ...success, audioContent: fixture.audioContent });
  const events = await collect();
  const words = events.find(e => e.type === "words");
  expect(words?.words.at(-1)?.end_ms).toBe(fixture.duration_ms);
});
it("excludes the Info metadata frame from a real encoder fixture", async () => {
  const fixture = JSON.parse((await import("./fixtures/google-silence-info.json?raw")).default);
  expect(mp3DurationMs(Uint8Array.from(atob(fixture.audioContent), c => c.charCodeAt(0)))).toBe(fixture.duration_ms);
});
it.each(["Xing", "Info", "VBRI"])("excludes the first %s metadata frame and tolerates terminal zero padding", name => {
  const bytes = new Uint8Array(mp3().length + 7);
  bytes.set(mp3());
  const offset = 36; // MPEG-1 stereo side information is 32 bytes; VBRI also uses offset 36.
  bytes.set(new TextEncoder().encode(name), offset);
  expect(mp3DurationMs(bytes)).toBe(235);
});
it("refuses equal starts and a final word with no remaining audio", () => {
  for (const times of [[0, 0], [0, 0.261]]) {
    expect(() => mapGoogleWords(googleChunks("hello world")[0], times.map((timeSeconds, i) => ({ markName: `w${i}`, timeSeconds })), 261)).toThrow("speech_alignment_failed");
  }
});
it("trims the configured key before constructing the provider request", async () => {
  vi.mocked(fetch).mockImplementationOnce(async (_url, init) => {
    expect((init?.headers as Record<string, string>)["x-goog-api-key"]).toBe(key);
    return Response.json(success);
  });
  await collect("Hello world", voice, { GOOGLE_TTS_API_KEY: `${key}\n` });
});
it("supports signal composition inside the configured workerd runtime", () => {
  expect(typeof WebSocketPair).toBe("function");
  const a = new AbortController(), b = new AbortController();
  const signal = AbortSignal.any([a.signal, b.signal]);
  b.abort(); expect(signal.aborted).toBe(true);
});
it("cancels a stalled provider response body at the actual deadline", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(5));
  let cancelled = false;
  vi.mocked(fetch).mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"audioContent":"')); },
    cancel() { cancelled = true; },
  })));
  await expect(collect()).rejects.toThrow("speech_provider_failed");
  expect(cancelled).toBe(true);
});
it("does not wait for a stalled cancellation hook after the response deadline", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(5));
  vi.mocked(fetch).mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"audioContent":"')); },
    cancel() { return new Promise(() => {}); },
  })));
  const outcome = await Promise.race([
    collect().then(() => "unexpected_success", e => e.code),
    new Promise(resolve => setTimeout(() => resolve("deadline_hung"), 100)),
  ]);
  expect(outcome).toBe("speech_provider_failed");
});
it("refuses an oversized body without waiting for its first cancellation hook", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)); },
    cancel() { return new Promise(() => {}); },
  })));
  const outcome = await Promise.race([
    collect().then(() => "unexpected_success", e => e.code),
    new Promise(resolve => setTimeout(() => resolve("cleanup_hung"), 100)),
  ]);
  expect(outcome).toBe("speech_provider_failed");
});
