// python3 scripts/check-ui.py -- node dev/dmList.check.mjs OUT_DIR
// A project's direct messages are listed above its channels: Priya's conversation, with its unread
// count, and pressing it opens the conversation beside the chat, which reads it. In a narrow
// window too.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none&relay=up&people&dms';

const browser = await chromium.launch({ headless: true });
try {
  for (const [name, viewport] of [['desktop', { width: 1280, height: 820 }], ['narrow', { width: 900, height: 820 }]]) {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2, colorScheme: 'light' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => (new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort()));
    await page.goto(mockUrl.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

    const channels = page.locator('nav.channels');
    const list = channels.locator('section[aria-label="Direct messages"]');
    const row = list.locator('.dm-row');
    await row.first().waitFor({ timeout: 15_000 });
    assert.equal(await row.count(), 1, `${name}: one conversation`);
    assert.equal(await row.locator('.dm-row-name').innerText(), 'Priya Nair');
    assert.equal(await row.locator('.dm-row-unread').innerText(), '2');
    // The list sits above the channels' heading, inside the same column.
    // Read in one go: the chat redraws now and then, and swaps these nodes for new ones.
    const [dmTop, channelsTop] = await page.evaluate(() => {
      const nav = document.querySelector('nav.channels');
      return [nav.querySelector('section[aria-label="Direct messages"]'), nav.querySelector(':scope > .channels-head')].map((el) => el.getBoundingClientRect().top);
    });
    assert.ok(dmTop < channelsTop, `${name}: Direct messages (${dmTop}) above Channels (${channelsTop})`);
    const [rowBox, navBox] = await Promise.all([row.boundingBox(), channels.boundingBox()]);
    assert.ok(rowBox.x >= navBox.x && rowBox.x + rowBox.width <= navBox.x + navBox.width + 0.5, `${name}: the row fits its column`);
    assert.match(await list.ariaSnapshot(), /Priya Nair.*2 unread/s, `${name}: the count is read out`);
    await page.screenshot({ path: join(output, `dm-list-${name}${tag}.png`), clip: { x: 0, y: 0, width: viewport.width, height: 520 } });

    await row.click();
    const panel = page.locator('aside.dm-panel');
    await panel.waitFor();
    assert.equal(await panel.locator('h3').innerText(), 'Priya Nair');
    // Open, it's marked, and reading it clears its count.
    await row.locator('.dm-row-unread').waitFor({ state: 'detached', timeout: 15_000 });
    assert.equal(await row.getAttribute('aria-current'), 'true');
    await page.screenshot({ path: join(output, `dm-list-open-${name}${tag}.png`), clip: { x: 0, y: 0, width: viewport.width, height: 520 } });
    assert.deepEqual(errors, [], `${name}: page errors`);
    await page.close();
  }
  console.log('ok: direct messages are listed above the channels, with their unread count, and open beside the chat');
} finally {
  await browser.close();
}
