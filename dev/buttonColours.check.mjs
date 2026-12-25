// Headless check, in WebKit (the app's engine) and Chromium: on a sample of pages, a regular button is drawn
// black with white text, a call-out amber with black text, and a press that stops or deletes red; a PR pill keeps its own look.
//   python3 scripts/check-ui.py -- node dev/buttonColours.check.mjs   (SHOT_DIR for the shots)
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.env.SHOT_DIR;
const tag = process.env.SHOT_TAG ?? 'after';
const REGULAR = 'rgb(255, 255, 255) on rgb(21, 20, 15)';
const CALL_OUT = 'rgb(21, 20, 15) on rgb(255, 178, 0)';
const RED = 'rgb(255, 255, 255) on rgb(138, 28, 18)';
const view = (name) => (page) => page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), name);
const deploys = (page) => page.evaluate(async () => { localStorage.setItem('yoke.ship', 'deploys'); (await import('/src/app.ts')).setView('deploy'); });

const PAGES = [
  ['settings', '', openSettings, { 'section.autonomy button:text-is("Save autonomy")': REGULAR }],
  ['task', '', async (page) => {
    await view('board')(page);
    await page.locator('.board-view .card:has-text("Ask for microphone access") > button.t').click();
    await page.locator('.drawer .blocked-button').click();
  }, { '.unblock-actions .approve': CALL_OUT }],
  ['deploy', '', deploys, { '.deploy-refresh': REGULAR, '.deploy-site': CALL_OUT }],
  ['deploy-stop', '?site=live&ci=pr', deploys, { '.deploy-take-down': RED, '.ci-close': RED }],
  ['waiting', '?members=1&relay=up', async () => {}, { '.agent-prompt[aria-label$="waiting to join"] .options .btn:not(.primary)': RED }],
  ['node-agent', '', async (page) => {
    await page.locator('.panel-add-agent').click();
    const dialog = page.getByRole('dialog', { name: 'Add agents' });
    await dialog.locator('.where-here').click();
    await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
    await dialog.locator('.hire-node input').check();
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  }, { '.node-agent-stop': RED, '.node-agent-row-stop': RED }],
  ['library', '?library=demo', view('library'), { '.lib-add': REGULAR }],
  ['memory', '', view('memory'), { '.mem-history-scope [aria-pressed="false"]': 'rgb(85, 83, 75) on rgba(0, 0, 0, 0)' }],
  ['stop-work', '?epics', (page) => view('board')(page).then(() => page.locator('.epic-card[data-bead="yoke-r4m"]').dragTo(page.locator('.lane[data-column="backlog"]'))),
    { '.board-prompt [type="submit"]': RED }],
  ['inbox', '?hands', async (page) => {
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    await page.locator('section[aria-label="Only you can do"] .needs-toggle').click();
  }, { '.hands-list > li > button': REGULAR, '.hands-list .pr-pill': 'rgb(21, 20, 15) on rgba(0, 0, 0, 0)' }],
];

const wrong = [];
for (const type of [webkit, chromium]) {
  const browser = await type.launch({ headless: true });
  try {
    for (const [name, query, open, buttons] of PAGES) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(process.env.YOKE_MOCK_URL + query);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await open(page);
      for (const [selector, want] of Object.entries(buttons)) {
        const button = page.locator(selector).first();
        await button.waitFor();
        // A redraw can replace the button between finding and reading it, and a removed one has no colours.
        let got;
        do got = await button.evaluate((el) => el.isConnected && `${getComputedStyle(el).color} on ${getComputedStyle(el).backgroundColor}`);
        while (!got);
        if (got !== want) wrong.push(`${type.name()} ${name} ${selector}: ${got}, not ${want}`);
      }
      if (out) await page.screenshot({ path: `${out}/${tag}-${type.name()}-${name}.png` });
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
assert.deepEqual(wrong, []);
console.log('buttons ok');
