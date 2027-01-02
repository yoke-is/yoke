// Headless look at Settings > Read aloud's switch for Speak, in Chromium and WebKit: on, a new reply
// is read and the listening bar has no control for it; off, the next reply arrives as text and
// nothing is made or charged; and a person who had muted replies in an earlier version finds it off.
//   python3 scripts/check-ui.py --timeout 240 -- node dev/spokenReplies.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { inApp, record, seedThread } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const SPEECH = ['tts_charge', 'tts_speak', 'tts_natural'];
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const open = async (saved) => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
      const page = await context.newPage();
      if (saved) await page.addInitScript((s) => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); }, saved);
      await seedThread(page, ['spoken0', 'spoken1']);
      await page.goto(`${process.env.YOKE_MOCK_URL}?silent&voice&signedin=1&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      return page;
    };
    const speech = (page) => page.evaluate((cmds) => window.__tts.filter(([c]) => cmds.includes(c)).length, SPEECH);
    const reply = async (page, i, text) => {
      await page.locator(`.thread [data-msg^="spoken${i}"]`).first().waitFor({ state: 'attached' });
      await record(page, { type: 'reply', id: `spoken${i}`, at: Date.now(), file: `spoken${i}.md`, seq: null, is_final: true, text });
      // The chat shows a question's answer in its thread, so its row says it has one.
      await page.locator(`.thread .thread-bar[data-thread="spoken${i}"]`).waitFor();
    };
    const mode = (page, kind) => inApp(page, '/src/app.ts', ({ state, setMode }, k) => {
      if (k === 'settings') { window.__back = state.mode; setMode({ kind: k }); } else setMode(window.__back);
    }, kind);
    const spoken = (page) => page.getByRole('switch', { name: 'Read replies aloud in Speak' });
    const speakOn = (page) => page.locator('[data-mode="speak"][aria-pressed="true"]').waitFor();

    const page = await open();
    await page.locator('[data-mode="speak"]').click();
    await speakOn(page);
    await reply(page, 0, 'This reply is read aloud. '.repeat(40).trim());
    await page.waitForFunction(() => document.querySelector('.vc-state')?.textContent === 'Responding');
    assert.equal(await page.locator('.vc-listen button').count(), 0, 'the listening bar has no reply-audio control');
    await page.locator('.vc').screenshot({ path: `${out}/speak-responding-${name}.png` });

    await mode(page, 'settings');
    await spoken(page).waitFor();
    assert.equal(await spoken(page).isChecked(), true, 'on until a person turns it off');
    await spoken(page).click();
    assert.equal(await spoken(page).isChecked(), false);
    await page.locator('section[aria-label="Read aloud"]').screenshot({ path: `${out}/read-aloud-settings-${name}.png` });
    await mode(page, 'back');
    await speakOn(page);
    const before = await speech(page);
    await reply(page, 1, 'This one arrives as text.');
    // Long enough for the reply to be charged and read if the switch were on.
    await page.waitForTimeout(1500);
    assert.equal(await speech(page), before, 'off: nothing is made or charged');
    assert.notEqual(await page.locator('.vc-state').textContent(), 'Responding');
    assert.equal(await page.locator('.speak-refusal').count(), 0, 'off: nothing says replies are paused');

    const muted = await open({ 'yoke.voice.replyMuted': '1' });
    await mode(muted, 'settings');
    await spoken(muted).waitFor();
    assert.equal(await spoken(muted).isChecked(), false, 'replies muted in an earlier version stay off');
    console.log(`${name}: spoken replies on, off and muted before PASS`);
  } finally { await browser.close(); }
}
