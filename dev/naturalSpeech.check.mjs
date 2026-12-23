// Exercise opt-in, real browser MP3 playback and highlighting, text masking, Stop and Mac fallback.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { openReplies } from './threadFixture.mjs';

const { audioContent } = JSON.parse(await readFile(new URL("../relay/test/fixtures/google-silence.json", import.meta.url), "utf8"));
const syntheticSecret = ["ghp_", "TEST_ONLY_123456"].join("");
const thread = [
  { type: "sent", id: "naturalspeech", at: 1000, to: "01SEEDLOCAL", label: "Concierge", text: "Read this." },
  { type: "reply", id: "naturalspeech", at: 1001, file: "naturalspeech.md", seq: null, is_final: true, text: `First word. ${syntheticSecret} stays private. See example.com/private?code=1234 now.\n\nSecond paragraph.` },
];
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  args: ["--autoplay-policy=no-user-gesture-required"],
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(12_000);
  await page.addInitScript(([thread, mp3_b64]) => {
    localStorage.setItem("yoke-mock-thread-01SEEDLOCAL", JSON.stringify(thread));
    window.__naturalAudio = (text) => ({
      status: "audio",
      clips: [{
        mp3_b64,
        words: [...text.matchAll(/\S+/g)].map((m, i, arr) => ({
          start_ms: Math.floor(i * 500 / arr.length),
          end_ms: Math.floor((i + 1) * 500 / arr.length),
          text_start: m.index,
          text_end: m.index + m[0].length,
        })),
      }],
    });
    window.__naturalSpeech = window.__naturalAudio;
    window.__mediaProgress = 0;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      this.addEventListener("timeupdate", () => {
        window.__mediaProgress = Math.max(window.__mediaProgress, this.currentTime);
      });
      return play.call(this);
    };
  }, [thread, audioContent]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const reply = (await openReplies(page, "Second paragraph")).locator("[data-msg^='naturalspeech#']");
  const log = (cmd) => page.evaluate((cmd) => window.__tts.filter(([entry]) => entry === cmd).map(([, args]) => args), cmd);
  await page.evaluate(async () => {
    const { state, setMode } = await import("/src/app.ts");
    window.__previousMode = state.mode;
    setMode({ kind: "settings" });
  });

  const optIn = page.getByRole("switch", { name: "Use Google natural voice" });
  await optIn.waitFor();
  assert.equal(await optIn.isChecked(), false);
  await page.getByText(/Yoke sends the prepared reply text to Google/).waitFor();
  if (process.env.SHOT_DIR) await page.locator("#read-aloud-natural-help").screenshot({ path: `${process.env.SHOT_DIR}/natural-help-${process.env.SHOT_TAG ?? "after"}.png` });
  await optIn.click();
  await page.waitForFunction(() => localStorage.getItem("yoke-mock-natural-voice") === "on");
  await page.evaluate(async () => (await import("/src/app.ts")).setMode(window.__previousMode));

  await reply.getByRole("button", { name: "Listen", exact: true }).click();
  await page.waitForFunction(() => CSS.highlights.has("speaking"));
  await page.waitForFunction(() => window.__mediaProgress > 0.1);
  await page.waitForFunction(() => window.__tts.filter(([cmd]) => cmd === "tts_natural").length === 2);
  const [first, second] = await log("tts_natural");
  assert(!first.text.includes(syntheticSecret));
  assert.match(first.text, /redacted +stays private/);
  assert.match(first.text, /See link to example\.com now\./);
  assert(!first.text.includes("code=1234"));
  assert.match(second.text, /Second paragraph/);
  assert.equal((await log("tts_charge")).length, 0);
  assert.equal((await log("tts_speak")).length, 0);
  await reply.getByRole("button", { name: "Listen", exact: true }).waitFor();
  console.log("Opt-in played two paragraphs and highlighted words. Secret masked, a bare address read as its site. No local charge.");

  await page.evaluate(() => { window.__naturalSpeech = () => new Promise((resolve) => { window.__finishNatural = resolve; }); });
  await reply.getByRole("button", { name: "Listen", exact: true }).click();
  await page.waitForFunction(() => !!window.__finishNatural);
  await page.keyboard.press("Meta+Period");
  await page.getByRole("button", { name: "Resume", exact: true }).waitFor();
  await page.evaluate(() => window.__finishNatural({ status: "fallback" }));
  await reply.getByRole("button", { name: "Listen", exact: true }).waitFor();
  assert.equal((await log("tts_speak")).length, 0);
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await page.getByRole("button", { name: "Resume", exact: true }).waitFor({ state: "detached" });
  await page.evaluate(() => { window.__naturalSpeech = () => ({ status: "fallback" }); });
  await reply.getByRole("button", { name: "Listen", exact: true }).click();
  await page.getByRole("status").filter({ hasText: /Reading with your Mac’s voice/ }).first().waitFor();
  await page.waitForFunction(() => window.__tts.some(([cmd]) => cmd === "tts_speak"));
  assert.equal((await log("tts_charge")).length, 1, "a pre-audio fallback should use the shipped Mac meter");
  await reply.getByRole("button", { name: "Listen", exact: true }).waitFor();
  console.log("Stop discarded a late answer. A pre-audio refusal switched to a metered Mac voice.");

  const start = async () => {
    const before = (await log("tts_natural")).length;
    await reply.getByRole("button", { name: "Listen", exact: true }).click();
    await page.waitForFunction((before) => window.__tts.filter(([cmd]) => cmd === "tts_natural").length > before, before);
    return before;
  };
  const error = reply.locator(".listen-notice").filter({ hasText: "Couldn't read this reply aloud." });
  const insufficient = reply.locator(".listen-notice").filter({ hasText: "no credits left" });

  const spoke = (await log("tts_speak")).length;
  await page.evaluate(() => {
    window.__naturalSpeech = (text) => text.startsWith("Second")
      ? { status: "paid_fallback" }
      : window.__naturalAudio(text);
  });
  const paidStart = await start();
  await page.waitForFunction((spoke) => window.__tts.filter(([cmd]) => cmd === "tts_speak").length > spoke, spoke);
  await reply.getByRole("button", { name: "Listen", exact: true }).waitFor();
  const paidParagraphs = (await log("tts_natural")).slice(paidStart);
  assert.equal(paidParagraphs.length, 2);
  assert.equal(paidParagraphs[0].playback, paidParagraphs[1].playback);
  assert.match((await log("tts_speak")).at(-1).text, /^Second/);
  assert.equal((await log("tts_charge")).length, 1, "an already paid playback must not charge the full reply again");

  await page.evaluate(() => {
    window.__mediaProgress = 0;
    window.__naturalSpeech = (text) => ({ ...window.__naturalAudio(text), status: "partial" });
  });
  const partial = await start();
  await page.waitForFunction(() => window.__mediaProgress > 0.1);
  await error.waitFor();
  assert.equal((await log("tts_natural")).length, partial + 1, "partial audio must play before stopping the reply");
  assert.equal((await log("tts_charge")).length, 1);

  await page.evaluate(() => { window.__naturalSpeech = () => ({ status: "unavailable" }); });
  await start();
  await error.waitFor();
  assert.equal((await log("tts_charge")).length, 1, "an ambiguous transport failure must not bill through Mac");

  await page.evaluate(() => { window.__naturalSpeech = () => ({ status: "no_credits" }); });
  await start();
  await insufficient.waitFor();
  assert.equal((await log("tts_speak")).length, spoke + 1);
  assert.equal((await log("tts_charge")).length, 1);

  const beforeZero = (await log("tts_natural")).length;
  await page.evaluate(async () => {
    localStorage.setItem("yoke-mock-credit-units", "0");
    const { shared } = await import("/src/components/listenButton.ts");
    shared().stop();
  });
  await reply.getByRole("button", { name: "Listen", exact: true }).click();
  await insufficient.waitFor();
  assert.equal((await log("tts_natural")).length, beforeZero, "a fresh zero balance must not send prepared text");
  assert.equal((await log("tts_charge")).length, 1);
  console.log("Paid fallback reused the playback, partial audio played before the error, and ambiguous or insufficient outcomes did not bill twice.");

  await page.evaluate(() => localStorage.setItem("yoke-mock-credit-units", "10000000"));
  const observedRefusals = [];
  const expectedRefusals = [
    { kind: "stopped", message: "Everything is stopped. Resume to read a reply aloud." },
    { kind: "ai_off", message: "AI Enabled is off on this Mac." },
  ];
  for (const refusal of expectedRefusals) {
    await page.evaluate((refusal) => { window.__naturalSpeech = () => { throw refusal; }; }, refusal);
    await start();
    await reply.locator(".listen-notice").waitFor();
    observedRefusals.push(await reply.locator(".listen-notice").textContent());
  }
  assert.deepEqual(observedRefusals, expectedRefusals.map(({ message }) => message));
  assert.equal((await log("tts_charge")).length, 1, "native Stop and AI refusals must not fall back to paid Mac speech");
  console.log("Natural playback kept the Global Stop and AI Enabled refusal notices.");

} finally {
  await browser.close();
}
