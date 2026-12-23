// Run with: python3 scripts/check-ui.py [--base REF] -- node dev/ownerAgentStatus.check.mjs OUT_DIR
// An Owner's approved agent in the host's agents panel says what that Owner's Yoke last said of
// it: running or ended on their Mac. With no word for two minutes it says so, counting the
// minutes, and it turns to that by itself between redraws. It never says working or idle, and
// never shows green.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

/** The group's picture, cut out of the page by where it is: a redraw replaces the element, and a
 *  picture of the element itself then fails. */
async function shot(page, path) {
  const clip = await page.evaluate(() => {
    const group = document.querySelector('.owner-agents-group');
    group.scrollIntoView({ block: 'nearest' });
    const { x, y, width, height } = group.getBoundingClientRect();
    return { x, y, width, height };
  });
  await page.screenshot({ path, clip, animations: 'disabled' });
}

const browser = await chromium.launch({ headless: true });
try {
  for (const [word, line] of [
    ['running', "Running on Sam Ortiz's Mac"],
    ['ended', "Ended on Sam Ortiz's Mac"],
    ['silent', "No word from Sam Ortiz's Mac for 3 min"],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    if (word === 'running') await page.clock.install();
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.search = new URLSearchParams({ members: '3', owneragent: '1', ownerword: word, relay: 'up', silent: '1', update: 'none' });
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const row = page.locator('.owner-agents-group .owner-agent', { hasText: 'finch' });
    await row.waitFor();
    const note = row.locator('.note');
    const text = (await note.innerText()).trim();
    console.log(`${word}: ${JSON.stringify(text)}`);
    assert.equal(text, line);
    assert.doesNotMatch(text, /working|idle/i);
    // Found and read in one step: a redraw in between leaves a detached row, which has no colour.
    const color = await page.evaluate(() => getComputedStyle(document.querySelector('.owner-agents-group .owner-agent .note')).color);
    const [r, g, b] = color.match(/\d+/g).map(Number);
    assert.ok(!(g > r + 40 && g > b + 40), `${word}: the line isn't green (${color})`);
    await shot(page, join(output, `owner-agent-${word}-${tag}.png`));
    if (word === 'running') {
      // Two minutes on with nothing new from Sam's Mac, and no redraw: the line says so by itself.
      await page.clock.fastForward(121_000);
      await note.filter({ hasText: "No word from Sam Ortiz's Mac for 2 min" }).waitFor();
      console.log(`running, 2 min later: ${JSON.stringify((await note.innerText()).trim())}`);
      await shot(page, join(output, `owner-agent-aged-${tag}.png`));
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok');
} finally {
  await browser.close();
}
