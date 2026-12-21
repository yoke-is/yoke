// python3 scripts/check-ui.py -- node dev/voiceNote.check.mjs OUT_DIR
// Voice notes with Chromium's fake microphone: recorded beside the chat's box and a card's
// Discussion box, kept in the Library, transcribed (the mock's speech model answers one sample
// sentence a piece), sent, and played back from the message. Then Cancel keeps nothing, and a Mac
// without the speech model keeps the note and says it has no transcript.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : "";
mkdirSync(out, { recursive: true });
const SAID = "Ship the Library audio player before the release.";
const browser = await chromium.launch({ headless: true, args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"], ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });

  // The chat's box.
  const composer = page.locator(".composer-wrap");
  const text = composer.locator(".vc-text");
  await composer.getByRole("button", { name: "Record a voice note" }).click();
  await composer.getByRole("timer").waitFor();
  await page.waitForTimeout(2200);
  assert.match(await composer.getByRole("timer").textContent(), /^0:0[2-3] \/ 30:00$/);
  await composer.screenshot({ path: `${out}/1-recording${tag}.png` });
  await composer.getByRole("button", { name: "Stop", exact: true }).click();
  await page.waitForFunction(() => /^lib-\S+ /.test(document.querySelector(".composer-wrap .vc-text")?.value ?? ""), null, { timeout: 30_000 });
  const draft = await text.evaluate((e) => e.value);
  assert.equal(draft.replace(/^lib-\S+ /, ""), SAID, "the transcript follows the note's pill");
  await composer.screenshot({ path: `${out}/2-transcribed${tag}.png` });
  await composer.locator("button.vc-send").click();
  const sent = page.locator(".msg.me").filter({ hasText: "audio player" }).last();
  await sent.waitFor();
  const pill = sent.locator(".lib-audio .lib-pill");
  await pill.waitFor();
  assert.match(await pill.textContent(), /^Voice note 0:0[2-3]$/);
  await sent.getByRole("button", { name: /^Play Voice note/ }).click();
  const player = sent.locator("audio.lib-audio-player");
  await player.waitFor();
  assert.ok((await player.getAttribute("src")).startsWith("data:audio/"), "the recording plays from the Library's copy");
  await sent.screenshot({ path: `${out}/3-sent-playing${tag}.png` });

  // Cancel keeps nothing.
  await composer.getByRole("button", { name: "Record a voice note" }).click();
  await composer.getByRole("timer").waitFor();
  await composer.getByRole("button", { name: "Cancel the voice note" }).click();
  await composer.getByRole("button", { name: "Record a voice note" }).waitFor();
  assert.equal(await text.evaluate((e) => e.value), "");

  // A card's Discussion box.
  await page.getByText("Board", { exact: true }).first().click();
  await page.locator(".board .card:not(.epic-card)", { hasText: "Mock data for the board" }).first().click();
  const box = page.locator(".drawer .discussion-box");
  await box.waitFor();
  await box.scrollIntoViewIfNeeded();
  await box.getByRole("button", { name: "Record a voice note" }).click();
  await box.getByRole("timer").waitFor();
  await page.waitForTimeout(1200);
  await box.screenshot({ path: `${out}/4-card-recording${tag}.png` });
  await box.getByRole("button", { name: "Stop", exact: true }).click();
  await page.waitForFunction(() => /^lib-\S+ /.test(document.querySelector(".drawer .discussion-box textarea")?.value ?? ""), null, { timeout: 30_000 });
  assert.equal((await box.locator("textarea").inputValue()).replace(/^lib-\S+ /, ""), SAID);
  const section = page.locator(".drawer .card-discussion");
  const before = await section.locator(".discussion-line").count();
  await box.locator("button.post").click();
  const line = section.locator(".discussion-line").nth(before);
  await line.waitFor({ timeout: 30_000 });
  await line.locator(".lib-audio .lib-pill").waitFor();
  await line.getByRole("button", { name: /^Play Voice note/ }).click();
  await line.locator("audio.lib-audio-player").waitFor();
  await section.screenshot({ path: `${out}/5-card-sent${tag}.png` });

  // Both notes are in the Library, as recordings.
  await page.locator("nav.side").getByRole("button", { name: "Library", exact: true }).click();
  await page.locator("main.library .lib-item").first().waitFor();
  const notes = page.locator('main.library .lib-item[data-kind=audio]', { hasText: "Voice note" });
  assert.equal(await notes.count(), 2);

  // Without the speech model, the note is kept and the box says why it has no transcript.
  const bare = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  bare.on("pageerror", (e) => errors.push(e.message));
  await bare.goto(`${process.env.YOKE_MOCK_URL}?update=none&voicenote=nomodel`);
  await bare.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const c2 = bare.locator(".composer-wrap");
  await c2.getByRole("button", { name: "Record a voice note" }).click();
  await c2.getByRole("timer").waitFor();
  await bare.waitForTimeout(1000);
  await c2.getByRole("button", { name: "Stop", exact: true }).click();
  const said = c2.locator(".voice-note-said");
  await said.waitFor({ timeout: 30_000 });
  assert.equal(await said.textContent(), "Kept without a transcript. Yoke's speech model isn't on this Mac yet. To get it, choose \"to talk\" under the chat's message box.");
  assert.match(await c2.locator(".vc-text").evaluate((e) => e.value), /^lib-\S+ $/);
  await c2.screenshot({ path: `${out}/6-no-model${tag}.png` });

  assert.deepEqual(errors, []);
  console.log(`voice notes: recorded, transcribed, sent and played in the chat and on a card; ${await notes.count()} in the Library. Screenshots in ${out}`);
} finally {
  await browser.close();
}
