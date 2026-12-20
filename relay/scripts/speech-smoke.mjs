// Read-aloud check against the staging relay's hosted speech: a signed-in person reads their
// credits, has /api/speech read a fixed synthetic sentence in the Google natural voice, and the
// NDJSON stream is checked clip by clip (each MP3's length against its last word's end) and against
// the credits it took.
//
// 1. Sign in a Clerk test-mode address (name+clerk_test@domain, code 424242) with
//    scripts/clerk-sign-in-e2e.mjs in `app` mode and YOKE_TOKEN_OUT=<new file>:
//      YOKE_TOKEN_OUT=/tmp/speaker.json node scripts/clerk-sign-in-e2e.mjs app speaker+clerk_test@… …
// 2. Before the token's "exp": node relay/scripts/speech-smoke.mjs /tmp/speaker.json
// 3. Delete the token file.
//
// YOKE_RELAY defaults to staging; anything but staging or a local relay is refused. Prints no
// token and plays no audio. The account needs a credit or two. A 429 stops the run as THROTTLED.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const base = (process.env.YOKE_RELAY ?? "https://relay-staging.yoke.is").replace(/\/$/, "");
const relay = new URL(base);
if (!(relay.origin === "https://relay-staging.yoke.is" || (relay.protocol === "http:" && relay.hostname === "127.0.0.1")))
  throw new Error(`refusing relay ${relay.origin}: staging or 127.0.0.1 only`);
const [tokenFile] = process.argv.slice(2);
if (!tokenFile) throw new Error("usage: node relay/scripts/speech-smoke.mjs <token file>");
const { token, exp } = JSON.parse(readFileSync(tokenFile, "utf8"));
if (!(exp * 1000 > Date.now() + 120_000)) throw new Error("the token expires within 2 minutes (or has no exp): sign in again");
const ok = (c, what) => { if (!c) throw new Error(`FAIL: ${what}`); console.log(`ok   ${what}`); };

// The relay's own MP3 reader, so a clip's length is measured as the relay measured it.
const relayRoot = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "speech-smoke-"));
let mp3DurationMs;
try {
  execFileSync(join(relayRoot, "node_modules/.bin/esbuild"), [join(relayRoot, "src/mp3Duration.ts"), "--format=esm", `--outfile=${join(dir, "mp3.mjs")}`], { stdio: "pipe" });
  ({ mp3DurationMs } = await import(pathToFileURL(join(dir, "mp3.mjs")).href));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

async function call(path, init = {}) {
  const res = await fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  if (res.status === 429) throw new Error(`THROTTLED: the relay rate-limited ${init.method ?? "GET"} ${path} (429): wait a minute and run again`);
  return res;
}
const balance = async () => {
  const res = await call("/api/credits");
  const data = await res.json().catch(() => null);
  ok(res.status === 200 && Number.isSafeInteger(data?.balance_units), `credits read (${res.status})`);
  return data.balance_units;
};

// An operation id is a ULID; the relay takes one whose time part starts at 0-7.
const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const operation = "0" + Array.from(crypto.getRandomValues(new Uint8Array(25)), (b) => crockford[b % 32]).join("");
const text = "Hello from Yoke. This is a check of read aloud, with synthetic words only.";

const before = await balance();
const res = await call("/api/speech", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ operation, voice: "natural-us-c", text }),
});
if (res.status !== 200) throw new Error(`FAIL: speech answered ${res.status} ${JSON.stringify(await res.json().catch(() => null))}`);
ok(res.headers.get("content-type")?.startsWith("application/x-ndjson"), "speech streams NDJSON");
const events = (await res.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
const done = events.at(-1);
ok(done?.type === "done" && done.chars_billed > 0, `the stream ends with done (${done?.chars_billed} characters billed)`);
const clips = events.slice(0, -1);
ok(clips.length > 0 && clips.length % 2 === 0, `audio and words come in pairs (${clips.length / 2} clip(s))`);
let spoken = 0;
for (let i = 0; i < clips.length; i += 2) {
  const [audio, words] = [clips[i], clips[i + 1]];
  ok(audio.type === "audio" && words.type === "words" && words.words.length > 0, `clip ${i / 2 + 1} has audio and its words`);
  const ms = mp3DurationMs(Buffer.from(audio.mp3_b64, "base64"));
  const end = words.words.at(-1).end_ms;
  ok(Math.abs(ms - end) <= 1, `clip ${i / 2 + 1} is a ${ms} ms MP3 and its last word ends at ${end} ms`);
  spoken += words.words.length;
}
ok(spoken >= text.split(/\s+/).length, `every word is timed (${spoken})`);
const after = await balance();
ok(after < before, `the read took credits (${before - after} units)`);
console.log("Speech smoke passed.");
