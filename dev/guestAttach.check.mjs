// Headless check: an invited Owner or Collaborator attaches a screenshot and a sketch to a
// message, inside it as a pasted picture goes, and a file that isn't a picture is refused; a
// Viewer gets no message box.
//   python3 scripts/check-ui.py -- node dev/guestAttach.check.mjs OUT_DIR
//   python3 scripts/check-ui.py --base origin/main -- node dev/guestAttach.check.mjs OUT_DIR   (before: pictures only)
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
      await page.locator('.composer-wrap').screenshot({ path: `${out}/${tag}-${access}-composer.png` });
      await page.close();
      continue;
    }
    for (const label of ['Attach a file', 'Take a screenshot', 'Draw on a canvas']) assert.equal(await icon(label).count(), 1, `${access}: ${label}`);
    // The mock's file picker hands back a PDF: a joined project takes pictures only.
    await icon('Attach a file').click();
    await page.locator('.attach-note.error').waitFor();
    assert.equal(await page.locator('.attach-note.error').textContent(), "Couldn't attach that: Only pictures can be attached in a project you joined.");
    await page.locator('.composer-wrap').screenshot({ path: `${out}/${tag}-${access}-not-a-picture.png` });
    await icon('Take a screenshot').click();
    const box = page.locator('.vc-box');
    await box.locator('.attach-tile').first().waitFor();
    await box.locator('.vc-text').fill('This is what I see on the launch page.');
    await page.locator('.composer-wrap').screenshot({ path: `${out}/${tag}-${access}-composer.png` });
    await box.locator('.vc-text').press('Enter');
    const sent = page.locator('.msg.me').last();
    // The picture travels inside the message, as a pasted one does: shown, with no path on this Mac.
    await sent.locator('img').first().waitFor({ timeout: 10000 });
    assert.match(await sent.innerText(), /This is what I see on the launch page\./);
    assert.doesNotMatch(await sent.innerText(), /yoke-shots|Attached:/);
    await sent.scrollIntoViewIfNeeded();
    await sent.screenshot({ path: `${out}/${tag}-${access}-sent.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`OK (${tag})`);
} finally {
  await browser.close();
}
