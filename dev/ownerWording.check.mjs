// Headless look at an invited person's window: the person who runs the project is called by
// name, and an Owner, invited or not, is who may steer. For each invited role it reads the
// app bar, the Library note and the steer refusal; then the task drawer and an Owner's people list.
//   python3 scripts/check-ui.py --base origin/main -- node dev/ownerWording.check.mjs OUT_DIR
// check-ui sets SHOT_TAG (after, then before); the before run only takes pictures.
import assert from 'node:assert/strict';
import { openProjectSettings } from './projectMenu.mjs';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const check = tag !== 'before';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const open = async (query) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&relay=up&update=none&silent=1&${query}`);
  await page.locator('html[data-mock-ready]').waitFor();
  // Redraws while the window starts replace the app bar, and a picture of the old one never comes:
  // wait until the same one has stayed for longer than they are apart.
  await page.waitForFunction(() => {
    const el = document.querySelector('.app-bar');
    const seen = (window.__bar ??= {});
    if (seen.el !== el) Object.assign(seen, { el, since: performance.now() });
    return !!el && performance.now() - seen.since >= 500;
  }, null, { polling: 50 });
  return { page, errors };
};
const role = { owner: 'Admin', collaborator: 'Collaborator', viewer: 'Viewer' };
const kept = {
  owner: "Kept on Marlow's Mac. What you add is saved there under your name; as an Admin you can also edit and remove items.",
  collaborator: "Kept on Marlow's Mac. What you add is saved there under your name.",
  viewer: "Kept on Marlow's Mac.",
};
try {
  for (const access of ['owner', 'collaborator', 'viewer']) {
    const { page, errors } = await open(`library=demo&access=${access}`);
    const bar = page.locator('.app-bar .meta');
    await bar.waitFor();
    await page.locator('.app-bar').screenshot({ path: `${out}/bar-${access}-${tag}.png` });
    if (check) assert.equal(await bar.textContent(), `You're Sam, ${role[access]}`);
    if (access === 'collaborator') {
      const box = page.locator('.composer-wrap .vc-text');
      await box.click();
      await box.fill('@mock check the build');
      await page.keyboard.press('Escape');
      await box.press('Alt+Enter');
      await page.waitForTimeout(500);
      await page.locator('.composer-wrap').screenshot({ path: `${out}/steer-${access}-${tag}.png` });
      if (check) assert.match(await page.locator('body').textContent(), /Only an Admin can steer an agent\./);
    }
    await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
    const note = page.locator('main.library .lib-guest');
    await note.waitFor();
    await note.screenshot({ path: `${out}/library-${access}-${tag}.png` });
    if (check) {
      assert.equal(await note.textContent(), kept[access]);
      assert.deepEqual(errors, []);
    }
    await page.close();
  }
  {
    const { page, errors } = await open('access=collaborator');
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    const card = page.locator('.board-view .card:not(.epic-card)').first();
    await card.waitFor({ timeout: 15000 });
    await card.click();
    await page.locator('.drawer .task-assignee').waitFor();
    await page.waitForTimeout(1000);
    await page.locator('.drawer').screenshot({ path: `${out}/drawer-${tag}.png` });
    if (check) {
      const text = await page.locator('.drawer').textContent();
      assert.match(text, /Only Marlow can start this task\./);
      assert.match(text, /Comments stay on Marlow's Mac\./);
      assert.doesNotMatch(text, /\bthe (?:host|(?:project )?owner)\b/);
      assert.deepEqual(errors, []);
    }
    await page.close();
  }
  {
    const { page } = await open('signedin=1&access=owner');
    await openProjectSettings(page);
    await page.getByRole('button', { name: "See who's here" }).click();
    await page.getByRole('button', { name: 'Admit Kim Lee' }).waitFor();
    const facts = page.locator('.facts');
    await facts.screenshot({ path: `${out}/people-owner-${tag}.png` });
    if (check) assert.match(await facts.locator('.room > div:has(.member-avatar)').first().textContent(), /Marlow · Owner · runs this project$/);
    await page.close();
  }
  console.log(check ? 'owner wording: OK' : 'owner wording: pictures taken');
} finally {
  await browser.close();
}
