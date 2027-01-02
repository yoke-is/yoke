// Headless check: a new Mac's first screen lists the projects a signed-in account is already in,
// after Log in too, at a wide and a small window, light and dark.
//   python3 scripts/check-ui.py -- node dev/joinedList.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
await Promise.all([chromium, webkit].map(async (engine) => {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=fresh&relay=up&update=none&joinedlist`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const list = page.getByRole('region', { name: 'Your projects' });
    const logIn = page.getByRole('main').getByRole('button', { name: 'Log in', exact: true });
    await logIn.waitFor();
    assert.equal(await list.count(), 0, 'nothing is listed before Log in');
    await logIn.click();
    await list.getByText('Community garden').waitFor();
    await page.screenshot({ path: `${out}/${engine.name()}-after-log-in.png` });
    await page.close();
    for (const [name, query, colorScheme, size] of [
      ['listed', '&joinedlist', 'light', { width: 1280, height: 900 }],
      ['dark-small', '&joinedlist=part', 'dark', { width: 640, height: 900 }],
      ['failed', '&joinedlist=fail', 'light', { width: 1280, height: 900 }],
      ['none', '', 'light', { width: 1280, height: 900 }],
    ]) {
      const page = await browser.newPage({ viewport: size, colorScheme });
      await page.goto(`${process.env.YOKE_MOCK_URL}?mode=fresh&relay=up&update=none&signedin=1${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('main textarea[name=link]').waitFor();
      const list = page.getByRole('region', { name: 'Your projects' });
      if (name === 'none') await list.waitFor({ state: 'detached' });
      else if (name === 'failed') await list.getByRole('button', { name: 'Try again' }).waitFor();
      else {
        await list.getByText('Community garden').waitFor();
        assert.equal(await list.getByRole('listitem').count(), 4);
        await list.getByText("If you made it, it's on the Mac you shared it from. If you were invited, paste its invite link.").waitFor();
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing runs off the side');
      await page.screenshot({ path: `${out}/${engine.name()}-${name}.png` });
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`${engine.name()}: ok`);
}));
