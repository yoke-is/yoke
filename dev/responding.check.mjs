// python3 scripts/check-ui.py --base <base> -- node dev/responding.check.mjs
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.VOICE_SHOTS;
assert(out); mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
 await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
 await page.locator('html[data-mock-ready]').waitFor();
 await page.evaluate(async () => {
  const { createVoiceComposer } = await import('/src/voice/composer.ts');
  const { readStatus, shared } = await import('/src/components/listenButton.ts');
  const { chatShown, readNewReply } = await import('/src/components/readAloudSwitch.ts');
  await readStatus();
  let emit; const calls = [];
  const vc = createVoiceComposer({
   prefs: { get: k => k === 'yoke.voice.mode' ? 'speak' : null, set() {} },
   backend: { status: async () => ({ available: true, mic: 'authorized', settings_link: false, model_ready: true, model_loaded: true, listening: false }), prepare: async () => {}, start: async () => { calls.push('start'); return 'Mock microphone'; }, stop: async () => { calls.push('stop'); emit({ type: 'final', text: '' }); return ''; }, openSettings: async () => {}, onEvent: async cb => { emit = cb; return () => {}; } },
   send: () => { throw Error('Reply playback must not send'); },
  });
  const col = Object.assign(document.createElement('div'), { className: 'col' }); col.append(vc.el);
  document.querySelector('.composer-wrap').replaceChildren(col);
  await vc.controller.init(); vc.controller.setBackground(false);
  const body = document.createElement('div'); body.textContent = 'Here is the reply being read aloud with a visible response indicator. '.repeat(30);
  chatShown('response-check', false); chatShown('response-check', true);
  readNewReply('response-check:new', Date.now() + 1000, 'response-check:new', () => body);
  window.responseFixture = { vc, calls, player: shared() };
 });
 if (tag === 'before') {
  await page.screenshot({ path: join(out, 'responding-before.png') });
 } else {
  await page.waitForFunction(() => document.querySelector('.vc-state')?.textContent === 'Responding');
  // The mock's voice sends no measured levels, so no waveform shows; dev/respondingLevels.check.mjs
  // checks the waveform with measured samples.
  assert(await page.locator('.vc-level').isHidden(), 'A reply with no measured levels shows no waveform');
  assert.equal(await page.locator('.vc-level[data-unmeasured]').count(), 1, 'Hidden because no levels were measured');
  assert.equal(await page.locator('.read-aloud').count(), 0);
  assert.equal(await page.locator('[data-mode="speak"]').getAttribute('data-mic'), '');
  await page.screenshot({ path: join(out, 'responding-after.png') });
  await page.getByRole('button', { name: 'Mute reply audio', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.vc-state')?.textContent === 'Muted');
  const progress = await page.evaluate(() => window.responseFixture.player.state.word?.start ?? -1);
  await page.waitForFunction(n => (window.responseFixture.player.state.word?.start ?? -1) > n, progress);
  await page.screenshot({ path: join(out, 'responding-muted.png') });
  assert(await page.evaluate(() => window.__tts.filter(x => x[0] === 'tts_speak').at(-1)[1].muted));
  assert.equal(await page.evaluate(() => window.__tts.filter(x => x[0] === 'tts_charge').length), 1);
  await page.getByRole('button', { name: 'Mute reply audio', exact: true, pressed: true }).click();
  await page.waitForFunction(() => document.querySelector('.vc-state')?.textContent === 'Responding');
  assert.equal(await page.evaluate(() => window.__tts.filter(x => x[0] === 'tts_charge').length), 1);
  await page.evaluate(() => window.responseFixture.player.stop());
  await page.waitForFunction(() => window.responseFixture.calls.filter(x => x === 'start').length === 2);
 }
 console.log({ tag, defaultSpeakReply: tag !== 'before', mutedProgress: tag !== 'before' });
} finally { await browser.close(); }
