// Headless check: Invite people draws the Share dialog from its first frame. With the reads and the
// room's creation held back, no frame shows a smaller dialog that only offers to start sharing.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/inviteFirstFrame.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const HELD_MS = 900;
const browser = await chromium.launch({ headless: true });
const wrong = [];
try {
  // The sidebar has usually read that the project isn't shared before the press; hold that read too.
  for (const [name, held] of [['not-shared', ['room_create']], ['not-read-yet', ['room_view', 'room_create']]]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(({ held, ms }) => {
      let core;
      Object.defineProperty(window, '__TAURI_INTERNALS__', {
        configurable: true,
        get: () => core,
        set: (c) => {
          core = c;
          let real = c.invoke;
          Object.defineProperty(c, 'invoke', {
            configurable: true,
            get: () => async (cmd, ...rest) => {
              if (held.includes(cmd)) await new Promise((r) => setTimeout(r, window.__opened ? ms : cmd === 'room_view' ? 4000 : 0));
              return real(cmd, ...rest);
            },
            set: (f) => { real = f; },
          });
        },
      });
    }, { held, ms: HELD_MS });
    await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const invite = page.locator('.side .people-row button.people-invite');
    await invite.waitFor();
    if (name === 'not-shared') await page.waitForTimeout(500);
    await page.evaluate(() => {
      window.__opened = true;
      window.__frames = [];
      const look = () => {
        const d = document.querySelector('.dialog');
        const f = d && JSON.stringify({ height: Math.round(d.getBoundingClientRect().height), sections: [...d.querySelectorAll('.share-card h3')].map((x) => x.textContent), start: d.innerText.includes('Invite someone to this project') });
        if (f && f !== window.__frames.at(-1)) window.__frames.push(f);
        requestAnimationFrame(look);
      };
      look();
    });
    await invite.click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${out}/invite-${name}-first-${tag}.png` });
    // Closed and opened again while the room is still on its way.
    await page.keyboard.press('Escape');
    await invite.click();
    await page.locator('.dialog .room.share:not([aria-busy])').getByRole('button', { name: 'Create secret link' }).first().waitFor();
    await page.screenshot({ path: `${out}/invite-${name}-ready-${tag}.png` });
    const frames = (await page.evaluate(() => window.__frames)).map((f) => JSON.parse(f));
    console.log(name, JSON.stringify(frames));
    assert.ok(frames.length, 'the dialog was drawn');
    if (frames.some((f) => f.start || !f.sections.includes('Share a secret link') || !f.sections.includes('Invite by email'))) wrong.push(name);
    assert.deepEqual(errors, []);
    await page.close();
  }
  assert.deepEqual(wrong, [], 'every frame is the Share dialog');
  console.log('ok');
} finally {
  await browser.close();
}
