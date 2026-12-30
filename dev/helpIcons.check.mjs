// Headless check: every Settings section heading, each Board lane, the Library's add buttons and View,
// and the Agents panel show a ? on hover that asks about the whole of it.
//   python3 scripts/check-ui.py -- node dev/helpIcons.check.mjs OUT_DIR [chromium|webkit]
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const browser = await { chromium, webkit }[kind].launch({ headless: true, ...(kind === 'chromium' && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
  const app = (fn) => page.evaluate(fn);

  /** The ? fades in over 0.12 s, with no delay; with slow frames that took up to 0.6 s. Found anew each frame, as a redraw replaces it. */
  const shows = (label) => page.waitForFunction((label) => getComputedStyle(document.querySelector(`button.help-ask[aria-label="${label}"]`)).opacity === '1', label, { timeout: 1000 })
    .catch((e) => assert.fail(`${label}: shown on hover: ${e.message}`));

  /** Hover `host`, check its own ? shows, and screenshot the host and the page. */
  const shot = async (host, name, label) => {
    await host.evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
    const ask = host.locator(`button.help-ask[aria-label="${label}"]`);
    assert.equal(await ask.count(), 1, `${label}: one ?`);
    assert.equal(await ask.evaluate((b) => getComputedStyle(b).opacity), '0', `${label}: hidden until hovered`);
    await host.hover({ position: { x: 20, y: 10 } });
    await shows(label);
    // Again when a redraw replaced it mid-picture, as when the Library's list comes in.
    const picture = () => host.screenshot({ path: `${out}/help-${name}.png` });
    await picture().catch(picture);
    return ask;
  };

  await app(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
  await page.locator('.settings-content > section h2').first().waitFor();
  const headings = page.locator('.settings-content > section:not([hidden]) > h2');
  const names = await headings.evaluateAll((hs) => hs.map((h) => h.textContent));
  // By position: one heading's words can be part of another's.
  for (const [i, name] of names.entries()) {
    assert.equal(await headings.nth(i).locator(':scope > button.help-ask').getAttribute('aria-label'), `Ask about the ${name} settings`);
  }
  assert.ok(names.length > 10, `every section: ${names.join(', ')}`);
  await shot(page.locator('section.autonomy'), 'settings-autonomy', 'Ask about the Autonomy settings');
  await shot(page.locator('.settings-content > section').filter({ has: page.locator(':scope > h2', { hasText: /^Updates$/ }) }), 'settings-updates', 'Ask about the Updates settings');
  // The section list still reads each heading's words alone.
  const nav = await page.locator('nav[aria-label="Settings sections"] button').allInnerTexts();
  assert.deepEqual(nav, names);
  await page.screenshot({ path: `${out}/help-settings-page.png` });

  await app(async () => { const a = await import('/src/app.ts'); a.setMode({ kind: 'view' }); a.setView('board'); });
  await page.locator('section.lane').first().waitFor();
  await shot(page.locator('section.lane-in_progress'), 'board-lane', 'Ask about the In progress lane');
  await page.locator('section.lane-in_progress').hover({ position: { x: 20, y: 10 } });
  await shows('Ask about the In progress lane');
  await page.screenshot({ path: `${out}/help-board-page.png` });
  const laneAsk = page.locator('section.lane-in_progress h3 > button.help-ask');
  await laneAsk.click();
  await page.locator('.yk-pop').waitFor();
  await page.screenshot({ path: `${out}/help-board-asked.png` });
  console.log({ boxed: await page.locator('.yk-pop .sel-tag').innerText() });
  await page.locator('.yk-pop-close').click();

  await app(async () => (await import('/src/app.ts')).setView('library'));
  await page.locator('.lib-adders').waitFor();
  await shot(page.locator('.lib-adders'), 'library-add', 'Ask about adding to the Library');
  await shot(page.locator('.lib-tools'), 'library-view', "Ask about the Library's views");
  await page.screenshot({ path: `${out}/help-library-page.png` });

  await app(async () => (await import('/src/app.ts')).setView('chat'));
  const panel = page.locator('aside.panel.help-ask-host');
  await panel.waitFor();
  await shot(panel, 'agents-panel', 'Ask about the agents list');
  await page.screenshot({ path: `${out}/help-agents-page.png` });

  assert.deepEqual(errors, []);
  console.log('ok', { out, sections: names.length });
} finally {
  await browser.close();
}
