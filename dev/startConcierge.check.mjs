// Headless check of a project whose Concierge isn't running (the terminal it ran in was closed): the
// agents panel says so and Start the Concierge brings it back, whether its whole kitchen is down or
// only the Concierge exited, here and on another Mac; a start that fails says why and stays offered.
//   python3 scripts/check-ui.py -- node dev/startConcierge.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
/** The panel's picture, taken again when a poll drew a new panel in place of the one being taken. */
const shoot = async (panel, path) => {
  for (let left = 5; ; left--) {
    try { return await panel.screenshot({ path, animations: 'disabled' }); } catch (e) { if (!left || !/not attached/.test(e.message)) throw e; }
  }
};
try {
  const errors = [];
  for (const scheme of ['light', 'dark']) {
    for (const flag of ['off', 'exited', 'mac-off', 'mac-exited']) {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: scheme })).newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?restart=${flag}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      // The other Mac's agents are read some seconds after this one's.
      const start = page.locator('.concierge-start');
      await start.waitFor();
      assert.equal(await start.count(), 1, flag);
      const panel = page.locator('aside.panel');
      const text = await panel.innerText();
      if (flag.endsWith('exited')) assert.match(text, /Not running/);
      assert.equal(await start.evaluate((x) => x.scrollWidth <= x.clientWidth && x.offsetHeight < 40), true, `${flag}: the button is one whole line`);
      assert.doesNotMatch(text, /supervisor unavailable|kitchen open|No Concierge in swarm/, flag);
      if (flag === 'off') assert.match(text, /This project's agents aren't running\./);
      if (flag === 'mac-off') assert.match(text, /Agents on imac aren't running\./);
      const [b, box] = [await start.boundingBox(), await panel.boundingBox()];
      assert.ok(b.x >= box.x && b.x + b.width <= box.x + box.width, `${flag}: the button fits the panel`);
      await shoot(panel, `${out}/start-${flag}-${scheme}.png`);
      await start.focus();
      await page.keyboard.press('Enter');
      await page.locator('.concierge-start[aria-disabled=true]').waitFor();
      assert.match(await start.innerText(), /^Starting /);
      assert.equal(await start.evaluate((x) => x === document.activeElement), true, `${flag}: the keyboard keeps its place`);
      await start.waitFor({ state: 'detached' });
      await page.screenshot({ path: `${out}/started-${flag}-${scheme}.png`, animations: 'disabled' });
      await page.close();
    }
  }
  const page = await browser.newPage();
  await page.goto(`${process.env.YOKE_MOCK_URL}?restart=off&startfails`);
  await page.locator('.concierge-start').click();
  await page.locator(".restart-details summary").waitFor();
  await page.locator('.concierge-start:not([aria-disabled])').waitFor();
  assert.equal(await page.locator(".restart-details p").isVisible(), false, "kitchen's words stay folded");
  await page.getByText("Yoke couldn't start AD.").first().waitFor();
  await page.screenshot({ path: `${out}/start-fails.png`, animations: 'disabled' });
  assert.deepEqual(errors, []);
  console.log('start the Concierge check passed');
} finally {
  await browser.close();
}
