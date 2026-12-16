// Fixed synthetic text only. No project data, credentials or audio are printed.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
const root = fileURLToPath(new URL("../", import.meta.url));
const mock = process.argv.slice(2).includes("--mock");
if (!mock && !process.env.GOOGLE_TTS_API_KEY) {
  console.error("Missing GOOGLE_TTS_API_KEY. Use --mock until a restricted development key is available.");
  process.exit(2);
}
const dir = await mkdtemp(join(tmpdir(), "yoke-tts-smoke-"));
let ready = false;
try {
  execFileSync(join(root, "node_modules/.bin/esbuild"), [join(root, "src/googleTts.ts"), "--bundle", "--format=esm", "--platform=neutral", `--outfile=${join(dir, "adapter.mjs")}`], { stdio: "pipe" });
  const { googleSpeech, GOOGLE_VOICES } = await import(pathToFileURL(join(dir, "adapter.mjs")).href);
  ready = true;
  if (mock) {
    const fixture = JSON.parse(await readFile(join(root, "test/fixtures/google-silence.json"), "utf8"));
    globalThis.fetch = async (url, init) => {
      if (url !== "https://texttospeech.googleapis.com/v1beta1/text:synthesize") throw Error("Unexpected endpoint");
      const ssml = JSON.parse(init.body).input.ssml;
      const marks = [...ssml.matchAll(/name="(w\d+)"/g)].map(m => m[1]);
      return Response.json({ audioContent: fixture.audioContent, timepoints: marks.map((markName, i) => ({ markName, timeSeconds: i / marks.length * 0.4 })) });
    };
  }
  const text = "Hello from Yoke. These computer-generated voices read your replies aloud.";
  let clips = 0, words = 0, billed = null;
  for await (const event of googleSpeech(text, GOOGLE_VOICES[0].id, { GOOGLE_TTS_API_KEY: mock ? "mock-only" : process.env.GOOGLE_TTS_API_KEY })) {
    if (event.type === "audio") clips++;
    if (event.type === "words") words += event.words.length;
    if (event.type === "done") billed = event.chars_billed;
  }
  if (!clips || !words || !billed) throw Error("Missing speech output");
  console.log(`${mock ? "MOCK" : "LIVE"} adapter smoke passed: ${clips} clip(s), ${words} aligned words, ${billed} billable input characters. ${mock ? "Silent fixture; no Google call or audible-quality claim." : "Synthetic text only; no project data sent."}`);
} catch (error) {
  console.error(!ready ? "Adapter build or import failed. Check the relay install and source build." : ["invalid_text", "invalid_voice", "speech_unavailable", "speech_provider_failed", "speech_alignment_failed"].includes(error?.code) ? error.code : "Speech smoke failed.");
  process.exitCode = 1;
} finally { await rm(dir, { recursive: true, force: true }); }
