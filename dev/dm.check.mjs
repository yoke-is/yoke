// python3 scripts/check-ui.py -- node dev/dm.check.mjs OUT_DIR
// Direct messages: the Inbox lists unread ones and opening one reads it; the person panel's
// Message opens the conversation, which warns before the first send that it can't be recalled;
// a sent message says Delivered, or Not delivered yet with Send again; one whose picture an older
// Yoke dropped says so until it is sent again. Delete my copy takes the
// conversation off this Mac, and Undo brings it back.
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => (new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort()));
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => {
    const { setMode } = await import('/src/app.ts');
    setMode({ kind: 'inbox' });
  });

  // The Inbox lists Priya's two unread messages as one conversation, and the sidebar counts it.
  const section = page.locator('section[aria-label="Direct messages"]');
  const row = section.locator('.inbox-item');
  await row.first().waitFor({ timeout: 15_000 });
  assert.equal(await row.count(), 1);
  assert.match(await row.innerText(), /Priya Nair/);
  assert.match(await row.innerText(), /2 new/);
  await page.screenshot({ path: join(output, `dm-inbox${tag}.png`) });

  // Opening it shows the conversation beside the chat, which reads it: the Inbox empties.
  await row.click();
  const panel = page.locator('aside.dm-panel');
  await panel.waitFor();
  assert.equal(await panel.locator('h3').innerText(), 'Priya Nair');
  assert.equal(await panel.locator('.dm-line').count(), 2);
  assert.ok(await panel.locator('.dm-notice').isVisible(), 'warns before the first send');
  assert.match(await panel.locator('.dm-notice').innerText(), /can't be recalled/);
  await page.waitForFunction(async () => {
    const { inboxBadge } = await import('/src/components/inboxView.ts');
    return inboxBadge() === 0;
  }, null, { timeout: 15_000 });

  // A sent message is Delivered once the other Mac has it, and the warning goes.
  await panel.locator('textarea').fill('Looking now.');
  await panel.locator('.dm-send').click();
  // Exact text: "Not delivered yet" also contains "delivered".
  const first = panel.locator('.dm-line.mine', { hasText: 'Looking now.' }).locator('.dm-status');
  await first.getByText(/^Delivered$/).waitFor({ timeout: 15_000 });
  assert.ok(await panel.locator('.dm-notice').isHidden(), 'no warning after the first send');

  // One the other Mac never confirmed offers Send again.
  await panel.locator('textarea').fill('OFFLINE test');
  await panel.locator('textarea').press('Enter');
  const pending = panel.locator('.dm-line.mine', { hasText: 'OFFLINE test' }).locator('.dm-status');
  await pending.waitFor();
  assert.match(await pending.innerText(), /Not delivered yet/);
  assert.ok(await pending.locator('button', { hasText: 'Send again' }).isVisible());
  assert.equal(await first.innerText(), 'Delivered');
  await page.screenshot({ path: join(output, `dm-conversation${tag}.png`) });

  // Priya's pill on her chat line opens her panel, whose Message opens the same conversation.
  await panel.locator('.side-panel-close').click();
  await panel.waitFor({ state: 'detached' });
  await page.locator('.person-pill', { hasText: 'Priya Nair' }).first().click();
  const card = page.locator('aside.person-panel');
  await card.locator('.person-message').click();
  await panel.waitFor();
  assert.equal(await panel.locator('.dm-line').count(), 4);
  await page.screenshot({ path: join(output, `dm-from-card${tag}.png`) });

  // Delete my copy empties this Mac's conversation and says the other person keeps theirs.
  await panel.locator('.dm-forget').click();
  const gone = panel.locator('.dm-deleted');
  await gone.waitFor();
  assert.match(await gone.innerText(), /Deleted your copy of this conversation\. Priya Nair still has theirs\./);
  assert.equal(await panel.locator('.dm-line').count(), 0);
  assert.ok(await panel.locator('.dm-forget').isHidden(), 'nothing left to delete');
  await page.screenshot({ path: join(output, `dm-deleted${tag}.png`) });
  // Undo brings every message back.
  await gone.locator('.dm-undo').click();
  await gone.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.querySelectorAll('aside.dm-panel .dm-line').length === 4);
  assert.ok(await panel.locator('.dm-forget').isVisible());

  // A picture an older Yoke dropped isn't called Delivered; sent again to an updated one, it is.
  await page.evaluate(async () => {
    const { dmOpen, sendPictureDm } = await import('/src/dm.ts');
    const { state } = await import('/src/app.ts');
    const p = state.projects.find((x) => dmOpen(x.id));
    const c = Object.assign(document.createElement('canvas'), { width: 240, height: 120 });
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, 240, 120);
    g.strokeStyle = '#c60'; g.lineWidth = 4; g.strokeRect(20, 20, 200, 80);
    await sendPictureDm(p.id, dmOpen(p.id), 'OLDER sketch', c.toDataURL('image/png'));
  });
  const dropped = panel.locator('.dm-line.mine', { hasText: 'OLDER sketch' }).locator('.dm-status');
  await dropped.getByText(/^Delivered without the picture\. Priya Nair needs to update Yoke to see it; then send it again\. Send again$/).waitFor({ timeout: 15_000 });
  await page.screenshot({ path: join(output, `dm-picture-dropped${tag}.png`) });
  await dropped.locator('button', { hasText: 'Send again' }).click();
  await dropped.getByText(/^Delivered$/).waitFor({ timeout: 15_000 });

  assert.deepEqual(errors, []);

  // A window that only joined someone's project has no Inbox: its sidebar has Direct messages,
  // counting the unread conversation, and opens it.
  const guestUrl = new URL(mockUrl);
  guestUrl.search = 'signedin=1&silent=1&update=none&relay=up&mode=guest&dms';
  const guest = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  guest.on('pageerror', (error) => errors.push(error.message));
  await guest.route('**/*', (route) => (new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort()));
  await guest.goto(guestUrl.href);
  await guest.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const dmRow = guest.locator('nav.side button', { hasText: 'Direct messages' });
  await dmRow.waitFor({ timeout: 15_000 });
  assert.equal(await dmRow.locator('.inbox-badge').innerText(), '1');
  await guest.screenshot({ path: join(output, `dm-guest-row${tag}.png`) });
  await dmRow.click();
  const guestPanel = guest.locator('aside.dm-panel');
  await guestPanel.waitFor();
  assert.equal(await guestPanel.locator('h3').innerText(), 'Marlow');
  await dmRow.locator('.inbox-badge').waitFor({ state: 'detached', timeout: 15_000 });
  await guest.screenshot({ path: join(output, `dm-guest-open${tag}.png`) });
  assert.deepEqual(errors, []);
  console.log('dm check passed');
} finally {
  await browser.close();
}
