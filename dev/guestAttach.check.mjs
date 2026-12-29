// Headless check: an invited Owner or Collaborator attaches a Markdown file and a screenshot to a
// message, inside it as a pasted text and picture go, and a file that is neither text nor a picture
// is refused; a Viewer gets no message box.
//   python3 scripts/check-ui.py -- node dev/guestAttach.check.mjs OUT_DIR
//   python3 scripts/check-ui.py --base origin/main -- node dev/guestAttach.check.mjs OUT_DIR   (before: a Markdown file is refused)
//   CHECK=after python3 scripts/check-ui.py --base origin/main -- node dev/guestAttach.check.mjs OUT_DIR   (fails on main)
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
// CHECK=after asserts in the before run too, to show the check fails on main.
const after = (process.env.CHECK ?? tag) === 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const access of ['owner', 'collaborator', 'viewer']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // The mock's file picker hands back a PDF; `__picked` makes it another file.
    await page.route(/\/dev\/mock\.ts/, async (route) => {
      const got = await route.fetch();
      const body = (await got.text()).replace('/Users/me/agents/yoke/notes/design review.pdf', '/Users/me/__PICKED__');
      assert.match(body, /__PICKED__/, "the mock's picked file");
      await route.fulfill({ response: got, body: body.replace('"/Users/me/__PICKED__"', '"/Users/me/" + window.__picked') });
    });
    await page.addInitScript((name) => { window.__picked = name; }, 'launch plan.md');
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=${access}&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.waitForTimeout(1500);
    const icon = (label) => page.locator(`[aria-label="${label}"]:visible`);
    if (access === 'viewer') {
      if (after) assert.equal(await icon('Attach a file').count(), 0, 'a Viewer attaches nothing');
      await page.screenshot({ path: `${out}/${tag}-viewer.png` });
      await page.close();
      continue;
    }
    if (!after) {
      await icon('Attach a file').click();
      await page.locator('.attach-note.error').waitFor();
      await page.screenshot({ path: `${out}/${tag}-${access}-window.png` });
      await page.locator('.composer-wrap').screenshot({ path: `${out}/${tag}-${access}-composer.png` });
      await page.close();
      continue;
    }
    for (const label of ['Attach a file', 'Take a screenshot', 'Draw on a canvas']) assert.equal(await icon(label).count(), 1, `${access}: ${label}`);
    const box = page.locator('.vc-box');
    await icon('Attach a file').click();
    await box.locator('.attach-chip', { hasText: 'launch plan.md' }).waitFor();
    assert.equal(await page.locator('.attach-note.error').count(), 0);
    await page.screenshot({ path: `${out}/${tag}-${access}-window.png` });
    await page.evaluate(() => { window.__picked = 'design review.pdf'; });
    await icon('Attach a file').click();
    await page.locator('.attach-note.error').waitFor();
    assert.equal(await page.locator('.attach-note.error').textContent(), "Couldn't attach that: Only pictures and text files can be attached in a project you joined.");
    await page.locator('.composer-wrap').screenshot({ path: `${out}/${tag}-${access}-refused.png` });
    await icon('Take a screenshot').click();
    await box.locator('.attach-tile').first().waitFor();
    await box.locator('.vc-text').fill('Is this plan right for the launch page?');
    await page.locator('.composer-wrap').screenshot({ path: `${out}/${tag}-${access}-composer.png` });
    await box.locator('.vc-text').press('Enter');
    const sent = page.locator('.msg.me').last();
    // The picture travels inside the message, as a pasted one does: shown, with no path on this Mac.
    await sent.locator('img').first().waitFor({ timeout: 10000 });
    assert.match(await sent.innerText(), /Is this plan right for the launch page\?/);
    assert.doesNotMatch(await sent.innerText(), /yoke-shots|Attached:|\/Users\/me/);
    assert.equal(await sent.locator('.paste-title').textContent(), 'launch plan.md · 7 lines');
    await sent.scrollIntoViewIfNeeded();
    await sent.screenshot({ path: `${out}/${tag}-${access}-sent.png` });
    await page.screenshot({ path: `${out}/${tag}-${access}-sent-window.png` });
    await sent.locator('.paste-open').click();
    const dialog = page.getByRole('dialog', { name: 'launch plan.md' });
    assert.match(await dialog.locator('.paste-body').textContent(), /^# Launch plan\n\n1\. Send the invites/);
    await page.screenshot({ path: `${out}/${tag}-${access}-open.png` });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`OK (${tag})`);
} finally {
  await browser.close();
}
