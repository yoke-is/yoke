import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

const script = fileURLToPath(new URL("../relay/scripts/speech-smoke.mjs", import.meta.url));
// A real MP3 of silence and its measured length, as the relay's own tests use.
const silence = JSON.parse(readFileSync(fileURLToPath(new URL("../relay/test/fixtures/google-silence.json", import.meta.url)), "utf8"));
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

type Answer = [number, string, string?];
// Runs the smoke against a stand-in relay on 127.0.0.1; `reply` answers each request with a
// status, a body and its content type.
async function smoke(reply: (method: string, url: string, n: number) => Answer, relay?: string) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const [status, body, type = "application/json"] = reply(req.method ?? "", req.url ?? "", seen.length);
    res.writeHead(status, { "content-type": type });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as AddressInfo).port;
    const dir = mkdtempSync(join(tmpdir(), "speech-smoke-"));
    dirs.push(dir);
    writeFileSync(join(dir, "speaker.json"), JSON.stringify({ token: "t", exp: Math.floor(Date.now() / 1000) + 600 }));
    const run = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
      execFile(process.execPath, [script, join(dir, "speaker.json")],
        { env: { ...process.env, YOKE_RELAY: relay ?? `http://127.0.0.1:${port}` } },
        (err, stdout, stderr) => resolve({ code: err ? (err.code as number) : 0, stdout, stderr })));
    return { ...run, seen };
  } finally {
    server.close();
  }
}

// One clip whose 14 words end where its MP3 does (or `late` ms after it).
const stream = (late = 0) => {
  const words = Array.from({ length: 14 }, (_, i) => ({ start_ms: i * 20, end_ms: i === 13 ? silence.duration_ms + late : (i + 1) * 20, text_start: 0, text_end: 1 }));
  return [{ type: "audio", mp3_b64: silence.audioContent }, { type: "words", words }, { type: "done", chars_billed: 74 }].map((e) => JSON.stringify(e)).join("\n") + "\n";
};
// Credits read 1000 units before the read and `after` units once it's done.
const relay = (speech: Answer, after = 990) => (method: string, url: string, n: number): Answer =>
  url === "/api/credits" ? [200, JSON.stringify({ balance_units: n === 1 ? 1000 : after, units_per_credit: 1000, entries: [], next_before: null })]
    : method === "POST" && url === "/api/speech" ? speech : [404, "{}"];

test("a read whose clips match their words and take credits passes", async () => {
  const run = await smoke(relay([200, stream(), "application/x-ndjson"]));
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("Speech smoke passed.");
  expect(run.stdout).toContain(`ok   clip 1 is a ${silence.duration_ms} ms MP3 and its last word ends at ${silence.duration_ms} ms`);
  expect(run.stdout).toContain("ok   the read took credits (10 units)");
  expect(run.seen).toEqual(["GET /api/credits", "POST /api/speech", "GET /api/credits"]);
}, 20_000);

test("a last word that ends after its clip's audio fails the run", async () => {
  const run = await smoke(relay([200, stream(50), "application/x-ndjson"]));
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain(`FAIL: clip 1 is a ${silence.duration_ms} ms MP3 and its last word ends at ${silence.duration_ms + 50} ms`);
}, 20_000);

test("a stream that stops before done says how it ended", async () => {
  const cut = stream().split("\n").slice(0, 2).join("\n") + "\n" + JSON.stringify({ type: "error", error: "speech_unavailable" }) + "\n";
  const run = await smoke(relay([200, cut, "application/x-ndjson"]));
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain('FAIL: the stream ends with done (it ended with {"type":"error","error":"speech_unavailable"})');
}, 20_000);

test("an audio clip without its words fails the run", async () => {
  const unpaired = stream().split("\n").filter((l) => !l.includes('"words"')).join("\n");
  const run = await smoke(relay([200, unpaired, "application/x-ndjson"]));
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain("FAIL: audio and words come in pairs (0.5 clip(s))");
}, 20_000);

test("a clip that isn't an MP3 fails the run with its clip named", async () => {
  const garbled = stream().replace(silence.audioContent, Buffer.from("not an mp3").toString("base64"));
  const run = await smoke(relay([200, garbled, "application/x-ndjson"]));
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain("FAIL: clip 1 is a readable MP3 (invalid_mp3)");
}, 20_000);

test("a refused read names the relay's answer", async () => {
  const run = await smoke(relay([402, JSON.stringify({ error: "insufficient_credits" })]));
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain('FAIL: speech answered 402 {"error":"insufficient_credits"}');
}, 20_000);

test("a read that took no credits fails the run", async () => {
  const run = await smoke(relay([200, stream(), "application/x-ndjson"], 1000));
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain("FAIL: the read took credits (0 units)");
}, 20_000);

test("a throttled read says so", async () => {
  const run = await smoke(relay([429, JSON.stringify({ error: "rate_limited" })]));
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain("THROTTLED: the relay rate-limited POST /api/speech (429)");
}, 20_000);

test("the production relay is refused before anything is sent", async () => {
  const run = await smoke(relay([200, stream(), "application/x-ndjson"]), "https://yoke.is");
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain("refusing relay https://yoke.is: staging or 127.0.0.1 only");
  expect(run.seen).toEqual([]);
}, 20_000);
