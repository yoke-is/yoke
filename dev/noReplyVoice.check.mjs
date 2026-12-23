// Speaking to Yoke still sends a transcript and gets a text reply, but no reply is spoken: no
// speech command runs, and no Listen, mute or Read aloud control shows, even with the voice
// settings an earlier version saved (Speak mode, Auto-send, replies not muted).
//   python3 scripts/check-ui.py --timeout 240 --base origin/main -- node dev/noReplyVoice.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'no-reply-voice-'));
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 860 } });
  page.setDefaultTimeout(60_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    localStorage.setItem('yoke.voice.mode', 'speak');
    localStorage.setItem('yoke.voice.autoSend', 'true');
    localStorage.setItem('yoke.voice.replyMuted', '0');
  });
  await page.goto(`${process.env.YOKE_MOCK_URL}?voice=1&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('main.chat .thread').waitFor();
  // Pressing Speak is what started reading replies aloud before.
  await page.locator('[data-mode="speak"]').click();

  // The mock microphone says one sentence; Auto-send sends it, and the mock answers it.
  const said = 'observed Phebe';
  await page.locator('.thread .msg', { hasText: said }).first().waitFor({ timeout: 90_000 });
  const mine = await page.locator('.thread .msg', { hasText: said }).count();
  console.log(`speaking sent the transcript (${mine} message)`);
  // The mock's agent answers by quoting what it was told, in the message's thread.
  await page.locator('main.chat .thread-bar').last().waitFor({ timeout: 60_000 });
  await page.locator('main.chat .thread-bar').last().click();
  await page.locator('.thread-panel .msg', { hasText: 'You said:' }).first().waitFor({ timeout: 60_000 });
  console.log('a text reply arrived');
  // Reading a reply aloud started within a few seconds of it arriving.
  await page.waitForTimeout(8000);
  await page.screenshot({ path: join(out, `chat-${tag}.png`) });
  await page.locator('.thread-panel .composer-wrap').screenshot({ path: join(out, `composer-${tag}.png`) });

  const tts = await page.evaluate(() => (window.__tts ?? []).map((x) => x[0]));
  const controls = await page.evaluate(() => ({
    listen: document.querySelectorAll('.listen-button').length,
    mute: document.querySelectorAll('.vc-mute').length,
    muted: [...document.querySelectorAll('.vc-state')].some((e) => /Muted|Responding/.test(e.textContent)),
  }));
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
  await page.locator('.settings h2').first().waitFor();
  const headings = await page.locator('.settings h2').allTextContents();
  console.log(`speech commands: ${JSON.stringify(tts)}; controls: ${JSON.stringify(controls)}; Read aloud in Settings: ${headings.includes('Read aloud')}`);

  assert.deepEqual(tts, [], 'no reply speech is generated or charged');
  assert.equal(controls.listen, 0, 'no Listen button on replies');
  assert.equal(controls.mute, 0, 'no mute control in the listening bar');
  assert.equal(controls.muted, false, 'no Muted or Responding state in the listening bar');
  assert.ok(!headings.includes('Read aloud'), 'no Read aloud section in Settings');
  assert.deepEqual(errors, [], 'page errors');
  console.log('PASS: speaking still sends and gets a text reply; nothing is read aloud');
} finally {
  await browser.close();
}
