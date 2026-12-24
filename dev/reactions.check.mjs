// Headless check of message reactions in the mock: an agent's reactions show, and people
// approve, reject and add their own.
//   python3 scripts/check-ui.py -- node dev/reactions.check.mjs OUT_DIR
// `nopush`: the mock announces the lines it adds for `reactions` before the page can hear it.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?reactions&nopush&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.thread .thread-bar[data-thread="01REACT"]').click();
  const panel = page.locator('.thread-panel');
  const sent = panel.locator('[data-msg="01REACT"]');
  const reply = panel.locator('[data-msg="01REACT#0"]');
  await reply.waitFor();
  await reply.scrollIntoViewIfNeeded();
  const chips = (m) => m.locator('.reaction-chip').evaluateAll((cs) => cs.map((c) => `${c.textContent}|${c.getAttribute('aria-pressed')}|${c.title}`));
  const thumbs = (m) => m.locator('.response-thumb').evaluateAll((cs) => cs.map((c) => `${c.textContent}|${c.getAttribute('aria-pressed')}|${c.title}`));
  const until = async (read, want) => {
    for (let i = 0; i < 40 && JSON.stringify(await read()) !== JSON.stringify(want); i++) await page.waitForTimeout(200);
    assert.deepEqual(await read(), want);
  };
  assert.deepEqual(await chips(sent), ['✅1|false|✅ from atlas']);
  assert.deepEqual(await thumbs(reply), ['2|true|Approve. 👍 from atlas and You', '|false|Reject']);
  // Seen without hovering, at the right edge of the response's words.
  await page.mouse.move(5, 5);
  assert.equal(await reply.locator('.reaction-add > summary').evaluate((s) => getComputedStyle(s).opacity), '1');
  const right = (sel) => reply.locator(sel).evaluate((e) => Math.round(e.getBoundingClientRect().right));
  assert.equal(await right('.response-thumb.down'), await right('.response-foot'));
  assert.match(await reply.locator('.response-foot').ariaSnapshot(), /button "Approve\. 👍 from atlas and You" \[pressed\][^]*button "Reject"/);
  await page.screenshot({ path: `${out}/1-thumbs.png` });

  // Let the first polls' redraws finish, as a person would before opening a menu.
  await page.waitForTimeout(3000);
  await reply.locator('.reaction-add > summary').click();
  await page.waitForTimeout(150);
  const picker = await reply.locator('.reaction-picker').boundingBox();
  assert.ok(picker.x >= 0 && picker.x + picker.width <= 1280 && picker.y >= 0, JSON.stringify(picker));
  await page.screenshot({ path: `${out}/2-picker-open.png` });
  await reply.getByRole('button', { name: 'React 🎉' }).click();
  await until(() => chips(reply), ['🎉1|true|🎉 from You']);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: `${out}/3-added.png` });

  // Its chip takes it back.
  await reply.locator('.reaction-chip', { hasText: '🎉' }).click();
  await until(() => chips(reply), []);

  // By keyboard: Reject takes the Approve back, and focus stays on the thumb over the redraws.
  await reply.locator('.response-thumb.down').focus();
  await page.keyboard.press('Enter');
  await until(() => thumbs(reply), ['1|false|Approve. 👍 from atlas', '1|true|Reject. 👎 from You']);
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'response-thumb down');
  await page.screenshot({ path: `${out}/4-rejected.png` });

  // The narrowest window the app allows: everything stays inside the message.
  await page.setViewportSize({ width: 760, height: 700 });
  await reply.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  const foot = await reply.locator('.response-foot').boundingBox();
  const box = await reply.boundingBox();
  assert.ok(foot.x >= box.x && foot.x + foot.width <= box.x + box.width + 1, JSON.stringify({ foot, box }));
  await page.screenshot({ path: `${out}/5-narrow.png` });

  // Someone invited: a Collaborator reacts as themselves, a Viewer sees the marks and no buttons.
  await page.setViewportSize({ width: 1280, height: 860 });
  for (const access of ['collaborator', 'viewer']) {
    await page.goto(`${process.env.YOKE_MOCK_URL}?reactions&nopush&mode=guest&access=${access}&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread .thread-bar[data-thread="01REACT"]').click();
    await reply.waitFor();
    await reply.scrollIntoViewIfNeeded();
    if (access === 'viewer') {
      assert.deepEqual(await thumbs(reply), []);
      assert.equal(await page.locator('.reaction-add').count(), 0);
      assert.equal(await reply.locator('.reaction-chip:not(:disabled)').count(), 0);
      assert.ok((await reply.locator('.reaction-chip').count()) > 0);
    } else {
      const before = await reply.locator('.response-thumb.up').textContent();
      await reply.locator('.response-thumb.up').click();
      await until(async () => [await reply.locator('.response-thumb.up').getAttribute('aria-pressed'), await reply.locator('.response-thumb.up').textContent()], ['true', String(Number(before) + 1)]);
    }
    await page.mouse.move(5, 5);
    await page.screenshot({ path: `${out}/6-${access}.png` });
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
