// Headless check of the question asked once about agents that only a matching name links to the
// signed-in person, or that were added while nobody was signed in: it shows, a yes or a no puts it away with Undo, and Undo asks again.
// Shots in both colour schemes and in a narrow window.
//   python3 scripts/check-ui.py -- node dev/ownerAsk.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [colorScheme, width, mac] of [['light', 1280], ['dark', 1280], ['light', 760], ['light', 760, 'mac'], ['light', 1280, 'mac']]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2, colorScheme });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin&ownerask${mac ? '=mac' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const bar = page.getByRole('region', { name: 'Whose agents these are' });
    const press = (name) => bar.getByRole('button', { name, exact: true }).click();
    const says = (text) => bar.getByText(text).waitFor({ timeout: 3000 });
    const asked = 'Are these 4 agents yours?';
    const shot = (name) => page.screenshot({ path: `${out}/${name}-${colorScheme}-${width}${mac ? '-mac' : ''}.png` });
    await says(asked);
    await says(mac ? 'added here while nobody was signed in' : 'under another Yoke account');
    await says('Yoke can then move them off a full Claude account, and you can change their autonomy.');
    await shot('ask');
    const box = await bar.evaluate((el) => ({ fits: el.scrollWidth <= el.clientWidth, right: el.querySelector('.limit-moved-actions').getBoundingClientRect().right }));
    assert.ok(box.fits && box.right <= width, 'the question and its buttons fit the window');
    await press("Yes, they're mine");
    await says('count as yours now. Yoke can move them off a full Claude account, and you can change their autonomy.');
    assert.equal(await bar.getByText(asked).count(), 0, 'answered, it is not asked again');
    await shot('yes');
    await press('Undo');
    await says('Any autonomy level you set meanwhile stays.');
    await shot('undone');
    await press("Yes, they're mine");
    await says('count as yours now');
    await press('Undo');
    await says(asked);
    // The person each agent is listed under: the last header above its row.
    const under = (name) => page.locator('ul.agents > .owner-head, ul.agents > .agent').evaluateAll((els, name) => {
      let head = -1;
      for (const el of els) {
        if (el.classList.contains('owner-head')) head++;
        else if (el.querySelector('.name')?.textContent.trim() === name) return head;
      }
      return null;
    }, name);
    if (mac && width === 1280) assert.equal(await under('hazel'), 0, "until an answer they are listed with the person's own");
    await press('No');
    await says("Yoke won't ask about them again.");
    if (mac && width === 1280) {
      await page.waitForFunction(() => [...document.querySelectorAll('ul.agents > .agent .name')].some((el) => el.textContent.trim() === 'hazel'));
      assert.ok(await under('hazel') > 0, "after a no they are listed apart from the person's own");
    }
    await shot('no');
    await press('OK');
    await bar.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok: asked once, answered yes and no, and undone');
} finally {
  await browser.close();
}
