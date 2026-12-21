// Headless check that a Concierge red for its questions says so on its row, opens the chat at the
// oldest one, and says where they are when the person types in its live view. `?agentpaused&asks`:
// Yoke's pause note, said apart, and one question of the Concierge's.
//   python3 scripts/check-ui.py -- node dev/agentAsks.check.mjs OUT_DIR [before]
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const before = process.argv[3] === 'before';
const tag = before ? 'before' : 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?agentpaused&asks&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const panel = page.locator('aside.panel');
  const ad = panel.locator('.agent:not(.remote-cook):has(.name:text-is("AD"))');
  await ad.waitFor();
  assert.match(await ad.getAttribute('class'), /mark-red/, 'AD is red for its question');
  // Yoke's own pause note is said apart, and isn't one of the questions counted.
  if (!before) assert.equal(await ad.locator('.thread-paused').count(), 1);
  await page.waitForTimeout(400);
  await panel.screenshot({ path: `${out}/1-panel-${tag}.png`, animations: 'disabled' });
  if (before) {
    console.log('before screenshots taken');
  } else {
    const line = ad.locator('.agent-asks');
    assert.match(await line.textContent(), /^Waiting on your answer · 1 question since /);
    // Its live view: typing there says where the question is.
    // The mock's own Concierge has no screen to preview, so its live view opens as the row's would.
    await page.evaluate(async () => {
      const [{ openLive }, { state }] = await Promise.all([import('/src/components/liveView.ts'), import('/src/app.ts')]);
      openLive(state.projects.find((p) => p.name === 'Yoke'), 'sous');
    });
    const live = page.locator('.live-view');
    await live.locator('.live-input').fill('testing');
    const note = live.locator('.live-asks-row');
    await note.waitFor();
    assert.match(await note.textContent(), /questions are in the chat, so typing here doesn't answer them: Waiting on your answer · 1 question since /);
    await page.waitForTimeout(300);
    await live.screenshot({ path: `${out}/2-live-${tag}.png`, animations: 'disabled' });
    await live.locator('header > .live-close:not(.live-popout)').click();
    // The row's line opens the chat at the question.
    await line.click();
    const asked = page.locator('main').getByText('Should the relay keep frames for 24 h or 7 days?').first();
    await asked.waitFor();
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${out}/3-chat-${tag}.png`, animations: 'disabled' });
  }
  assert.deepEqual(errors, []);
  console.log(`ok agent asks (${tag})`);
} finally {
  await browser.close();
}
