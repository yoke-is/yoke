// Headless look at where the person who runs a project is named: as Owner, never as Host.
// The People page's role line (the host's window), and in an invited person's window the
// chat header of the owner's message and the Accountable default.
//   python3 scripts/check-ui.py --base origin/main -- node dev/ownerLabels.check.mjs OUT_DIR
// check-ui sets SHOT_TAG (after, then before); the before run only takes pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const check = tag !== 'before';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const open = async (query) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?${query}&update=none&silent=1`);
  await page.locator('html[data-mock-ready]').waitFor();
  return { page, errors };
};
try {
  {
    const { page, errors } = await open('signedin=1');
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'people' }));
    const roles = page.locator('section.dir-person').first().locator('.dir-roles');
    await roles.waitFor();
    await page.locator('section.dir-person').first().screenshot({ path: `${out}/people-${tag}.png` });
    if (check) {
      const lines = await roles.locator('li strong').allTextContents();
      assert.ok(lines.length > 0 && lines.every((l) => l === 'Owner'), JSON.stringify(lines));
      assert.match(await roles.textContent(), /manages the project and approves what ships/);
      assert.deepEqual(errors, []);
    }
    await page.close();
  }
  {
    const { page, errors } = await open('mode=guest&relay=up&prompts=2');
    const header = page.locator('.who').filter({ hasText: 'DROdio' }).first();
    await header.waitFor({ timeout: 15000 });
    await page.locator('.chat-view, main').first().screenshot({ path: `${out}/guest-chat-${tag}.png` });
    if (check) {
      assert.match(await header.textContent(), /owner, /);
      assert.doesNotMatch(await page.locator('body').textContent(), /\bhost, \d/);
    }
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    const card = page.locator('.board-view .card:not(.epic-card)').first();
    await card.waitFor({ timeout: 15000 });
    await card.click();
    const chip = page.locator('.drawer .accountable-label .task-people-picker .arci-person');
    if (check) await chip.waitFor({ timeout: 10000 });
    else await page.waitForTimeout(1000);
    const box = await page.locator('.drawer').boundingBox();
    assert.ok(box, 'the guest task drawer is visible');
    await page.screenshot({ path: `${out}/guest-accountable-${tag}.png`, clip: box });
    if (check) {
      assert.match(await page.locator('.drawer .accountable-label .task-people-picker .arci-chip').getAttribute('data-label'), /\(project owner\)$/);
      assert.deepEqual(errors, []);
    }
    await page.close();
  }
  console.log(check ? 'owner labels: OK' : 'owner labels: pictures taken');
} finally {
  await browser.close();
}
