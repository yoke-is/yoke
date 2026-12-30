// Headless check: an epic's panel says where the epic deploys, its drop-down picks another of the
// project's previews, and Deploy publishes there; another epic still deploys to the project's own.
//   python3 scripts/check-ui.py -- node dev/epicDeploy.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? 'evidence/epic-deploy';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?site=several&epics=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));

  const openEpic = async (id) => {
    if (await page.locator('.drawer').count()) {
      await page.keyboard.press('Escape');
      await page.locator('.drawer').waitFor({ state: 'detached' });
    }
    await page.locator(`.card[data-bead="${id}"]`).first().click();
    const section = page.locator('.drawer .epic-deploy-section');
    await section.locator('button.epic-deploy:not([disabled])').waitFor();
    return section;
  };
  const section = await openEpic('yoke-7k2');
  const select = section.locator('select.epic-deploy-target');
  assert.deepEqual(await select.locator('option').allInnerTexts(), ["Yoke (the project's usual)", 'Metrics dashboard']);
  assert.equal(await section.locator('button.epic-deploy').innerText(), 'Deploy to Yoke');
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: `${out}/epic-deploy-usual.png` });

  await select.selectOption({ label: 'Metrics dashboard' });
  const go = section.locator('button.epic-deploy');
  await page.waitForFunction(() => document.querySelector('.drawer button.epic-deploy:not([disabled])')?.textContent === 'Deploy to Metrics dashboard');
  await go.click();
  const status = section.locator('.epic-deploy-status');
  await page.waitForFunction(() => /^Deployed to Metrics dashboard: /.test(document.querySelector('.drawer .epic-deploy-status')?.textContent ?? ''));
  const said = await status.innerText();
  console.log(said);
  assert.match(said, /^Deployed to Metrics dashboard: https:\/\/ydp-01seedlocal-786b15ecd0f3da6e\./);
  await section.screenshot({ path: `${out}/epic-deploy-picked.png` });

  // Dark, the button's words stay dark on its amber, and the drop-down is the page's colour.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
  const dark = await section.evaluate((el) => {
    const s = (q) => getComputedStyle(el.querySelector(q));
    return { words: s('button.epic-deploy').color, amber: s('button.epic-deploy').backgroundColor, field: s('.epic-deploy-target').backgroundColor };
  });
  await section.screenshot({ path: `${out}/epic-deploy-dark.png` });
  await page.screenshot({ path: `${out}/epic-deploy-dark-page.png` });
  assert.deepEqual(dark, { words: 'rgb(21, 20, 15)', amber: 'rgb(255, 178, 0)', field: 'rgb(24, 23, 21)' });
  await page.emulateMedia({ colorScheme: 'light' });

  // Another epic of the project still deploys to the project's own preview.
  const other = await openEpic('yoke-r4m');
  assert.equal(await other.locator('select.epic-deploy-target').inputValue(), '01SEEDLOCAL');
  assert.equal(await other.locator('button.epic-deploy').innerText(), 'Deploy to Yoke');
  // Reopened, the first epic kept its pick.
  const again = await openEpic('yoke-7k2');
  assert.equal(await again.locator('button.epic-deploy').innerText(), 'Deploy to Metrics dashboard');

  // A press on Deploy still deploys, once, to the preview it named, when a read ends under it.
  await page.keyboard.press('Escape');
  await page.locator('.drawer').waitFor({ state: 'detached' });
  await page.evaluate(() => {
    const later = Date.now() + 11_000 - performance.now();
    Date.now = () => later + performance.now();
    const core = window.__TAURI_INTERNALS__;
    const real = core.invoke;
    window.__deploys = [];
    window.__reads = 0;
    const held = new Promise((resolve) => { window.__answer = resolve; });
    core.invoke = async (cmd, args, options) => {
      if (cmd === 'site_deploy') window.__deploys.push(args.id);
      if (cmd === 'epic_deploy_targets' || cmd === 'site_deploy_state') { window.__reads++; await held; }
      return real(cmd, args, options);
    };
  });
  const reopened = await openEpic('yoke-7k2');
  const pressed = reopened.locator('button.epic-deploy');
  await page.waitForFunction(() => window.__reads > 0);
  await pressed.hover();
  await page.mouse.down();
  await page.evaluate(() => window.__answer());
  await page.waitForTimeout(300);
  await page.mouse.up();
  await page.waitForTimeout(500);
  const sent = await page.evaluate(() => ({ deploys: window.__deploys, reads: window.__reads }));
  console.log(JSON.stringify(sent));
  assert.deepEqual(sent.deploys, ['01SEEDLOCAL.786b15ecd0f3da6e'], 'the press deployed once, where its button said');
  await reopened.getByText('Deployed to Metrics dashboard: ').waitFor();
  await reopened.screenshot({ path: `${out}/epic-deploy-pressed.png` });

  // Saved picks that can't be read: it says so, offers no deploy, and goes on once one is made.
  await page.goto(`${process.env.YOKE_MOCK_URL}?site=several&epicpicks=unreadable&epics=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.card[data-bead="yoke-7k2"]').first().click();
  const unread = page.locator('.drawer .epic-deploy-section');
  await unread.getByText("Yoke can't read where this project's epics were set to deploy.").waitFor();
  assert.equal(await unread.locator('button.epic-deploy').count(), 0);
  assert.equal(await unread.locator('select').evaluate((el) => el.selectedOptions[0]?.textContent), 'Choose…');
  await unread.scrollIntoViewIfNeeded();
  await unread.screenshot({ path: `${out}/epic-deploy-unreadable.png` });
  await unread.locator('select').selectOption({ label: "Yoke (the project's usual)" });
  await unread.locator('button.epic-deploy:not([disabled])').waitFor();
  assert.equal(await unread.locator('button.epic-deploy').innerText(), 'Deploy to Yoke');
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
