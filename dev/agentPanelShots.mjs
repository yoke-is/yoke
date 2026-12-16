// Before/after shots of the chat view's Agents panel: the whole window at 760 and 1440 wide,
// every agent closed, then the first working agent opened.
//   python3 scripts/check-ui.py -- node dev/agentPanelShots.mjs OUT_DIR
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [760, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(process.env.YOKE_MOCK_URL);
    await page.locator('html[data-mock-ready]').waitFor();
    const panel = page.locator('aside.panel');
    await panel.locator('.agent').first().waitFor();
    // The update prompt, which comes late, would sit over the panel's top.
    await page.addStyleTag({ content: '.update-prompt { display: none !important; }' });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/closed-${width}.png` });
    // Where the line under the Chat/Board bar is, and the panel's, if it has one.
    const lines = await page.evaluate(() => {
      const y = (el) => (el ? Math.round(el.getBoundingClientRect().bottom) : null);
      const h2 = document.querySelector('aside.panel > h2');
      return { bar: y(document.querySelector('.sub-bar')), panel: h2 && getComputedStyle(h2).borderBottomWidth !== '0px' ? y(h2) : null };
    });
    console.log(`${width}: line under Chat/Board at ${lines.bar}, panel's at ${lines.panel}`);
    if (lines.panel !== null && lines.panel !== lines.bar) throw new Error(`the lines miss at ${width}: ${lines.bar} and ${lines.panel}`);
    const target = panel.locator('ul.agents > .agent.busy').first();
    await target.locator('.caret').click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/open-${width}.png` });
    // The open agent's ⋯ menu, then the remote Mac's.
    await target.locator('.more-btn').click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${out}/agent-menu-${width}.png` });
    await target.locator('.more-btn').click();
    const remoteRow = panel.locator('.remote-group ul.remote > li.agent').first();
    await remoteRow.scrollIntoViewIfNeeded();
    await remoteRow.hover();
    await remoteRow.locator('.more-btn').click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${out}/remote-menu-${width}.png` });
    await page.close();
    if (errors.length) throw new Error(errors.join('\n'));
  }
} finally {
  await browser.close();
}
