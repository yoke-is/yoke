// Headless check of when a channel's gear shows: hidden at rest, shown while its row is pointed at or
// has keyboard focus, and while its settings are open; always shown on a touch screen. Showing it
// changes no pill's size or place. All fixture data. SHOT_TAG=before only takes the pictures.
//   python3 scripts/check-ui.py --base origin/main -- node dev/channelGearHover.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

async function open(browser, options) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 2, ...options });
  page.setDefaultTimeout(30_000);
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&demochannels&calm&silent&relay=up&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.channel-row[data-channel="c-launch"]').click();
  await page.locator('.channel-row.current[data-channel="c-launch"]').waitFor();
  return page;
}

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await open(browser);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const row = page.locator('.channel-row[data-channel="c-launch"]');
    const gear = page.locator('.channels .channel-settings');
    const shown = () => gear.evaluate((g) => getComputedStyle(g).opacity);
    const boxes = () => page.evaluate(() => [...document.querySelectorAll('.channels .channel-row')].map((r) => { const b = r.getBoundingClientRect(); return [b.left, b.top, b.width, b.height].join(' '); }));
    const shot = async (what) => { if (out) await page.locator('.channels').screenshot({ path: `${out}/channel-gear-${what}-${name}${tag}.png` }); };
    const away = () => page.mouse.move(900, 300);

    await away();
    await shot('rest');
    if (process.env.SHOT_TAG === 'before') return;
    assert.equal(await shown(), '0', `${name}: hidden at rest, just after its channel was clicked`);
    const rest = await boxes();

    await row.hover();
    assert.equal(await shown(), '1', `${name}: shown while its row is pointed at`);
    assert.deepEqual(await boxes(), rest, `${name}: pointing at the row moves no pill`);
    await shot('hover');
    await page.locator('.channel-row[data-channel="c-design"]').hover();
    assert.equal(await shown(), '0', `${name}: hidden while another row is pointed at`);

    // Real key presses: WebKit doesn't count a scripted focus as the keyboard's, and needs Option to reach a button.
    const tab = () => page.keyboard.press(engine === webkit ? 'Alt+Tab' : 'Tab');
    const focused = (at) => at.evaluate((el) => el === document.activeElement);
    await away();
    await page.locator('.channel-row[data-channel="general"]').focus();
    await tab();
    assert.ok(await focused(row), `${name}: Tab reaches the open channel's row`);
    assert.equal(await shown(), '1', `${name}: shown while its row has keyboard focus`);
    await tab();
    assert.ok(await focused(gear), `${name}: Tab goes on to the gear`);
    assert.equal(await shown(), '1', `${name}: shown while it has keyboard focus itself`);
    assert.deepEqual(await boxes(), rest, `${name}: focus moves no pill`);
    await shot('focus');
    await tab();
    assert.equal(await shown(), '0', `${name}: hidden again once focus leaves`);

    await row.hover();
    await gear.click();
    const settings = page.locator('.channel-settings-panel');
    await settings.waitFor();
    await away();
    await page.evaluate(() => document.activeElement?.blur());
    assert.equal(await gear.getAttribute('aria-expanded'), 'true');
    assert.equal(await shown(), '1', `${name}: stays shown while its settings are open`);
    await shot('open');
    await settings.locator('.side-panel-close').click();
    await settings.waitFor({ state: 'detached' });
    await away();
    await page.evaluate(() => document.activeElement?.blur());
    assert.equal(await shown(), '0', `${name}: hidden again once they close`);
    assert.deepEqual(errors, []);

    // Playwright emulates a screen with no hover in Chromium only.
    if (engine === chromium) {
      const touch = await open(browser, { hasTouch: true, isMobile: true });
      assert.equal(await touch.evaluate(() => matchMedia('(hover: none)').matches), true, 'the touch page has no hover');
      const there = touch.locator('.channels .channel-settings');
      assert.equal(await there.evaluate((g) => getComputedStyle(g).opacity), '1', 'shown on a touch screen');
      await there.tap();
      await touch.locator('.channel-settings-panel').waitFor();
      if (out) await touch.screenshot({ path: `${out}/channel-gear-touch.png` });
    }
    console.log(`${name}: the gear shows on hover, on keyboard focus and while its settings are open`);
  } finally {
    await browser.close();
  }
}
await Promise.all([chromium, webkit].map(run));
console.log('channel gear check passed');
