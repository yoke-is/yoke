// Headless check of a question that waits on one person: the chat says on whom and why, the Inbox
// keeps it under With others (closed, in no count) until it is back with the Owner, and Take it and
// Hand it back move it between the two.
//   python3 scripts/check-ui.py -- node dev/questionWaits.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
for (const [engine, colorScheme] of [[chromium, 'light'], [webkit, 'dark']]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const width of [1280, 760]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2, colorScheme });
      page.setDefaultTimeout(10_000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const shot = (name) => page.screenshot({ path: `${out}/${engine.name()}-${width}-${name}.png` });
      await page.goto(`${process.env.YOKE_MOCK_URL}?people&questions&relay=up&signedin&silent&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const theirs = page.locator('.thread .question-note', { hasText: 'Waiting on Priya Nair · ' });
      await theirs.first().waitFor();
      assert.match(await theirs.first().textContent(), /^Waiting on Priya Nair · 2 h 0 minTake it$/);
      assert.equal(await theirs.first().locator('.question-waiting').getAttribute('title'), 'Accountable for epic-r2x');
      assert.equal(await page.locator('.thread .question-note').count(), 3);
      await page.locator('.thread .question-note', { hasText: 'Waiting on Priya Nair and you' }).waitFor();
      await page.locator('.thread .question-note', { hasText: 'Priya Nair answered. Waiting on you to approve' }).waitFor();
      await shot('1-chat');

      await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
      const needs = page.locator(".inbox section[aria-label='Needs you'] .inbox-item");
      const others = page.locator(".inbox section[aria-label='With others']");
      await others.waitFor();
      assert.equal(await needs.count(), 1, 'only the one that came back needs the Owner');
      assert.equal(await others.locator('.needs-toggle').textContent(), 'With others 1');
      assert.equal(await others.locator('.inbox-item').first().isVisible(), false, 'it starts closed');
      await shot('2-inbox');
      await others.locator('.needs-toggle').click();
      assert.equal(await others.locator('.inbox-item').count(), 1);
      await shot('3-with-others');

      const row = others.locator('li', { hasText: 'onboarding copy' });
      await row.locator('.question-take').click();
      await page.waitForFunction(() => document.querySelectorAll(".inbox section[aria-label='Needs you'] .inbox-item").length === 2);
      assert.equal(await others.count(), 0);
      await shot('4-taken');
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.locator(".inbox section[aria-label='Needs you'] .inbox-item", { hasText: 'onboarding copy' }).click();
      await shot('5-card');
      await page.getByRole('dialog').getByRole('button', { name: 'Discuss' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Show in the chat' }).click();
      const back = page.locator('.thread .question-hand-back');
      await back.waitFor();
      await back.click();
      await theirs.first().waitFor();
      assert.equal(await back.count(), 0);
      // Handed back, it stops needing the Owner everywhere: the Inbox's count and the rail's red mark.
      assert.equal(await page.locator('nav.side .inbox-badge').textContent(), '2');
      assert.equal(await page.locator('.rail-answer').count(), 1);
      await shot('6-handed-back');
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
}
console.log('ok a question waits on one person');
