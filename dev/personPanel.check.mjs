// python3 scripts/check-ui.py -- node dev/personPanel.check.mjs OUT_DIR
// A person's pill opens their side panel: Needs them (open) and Only they can do (closed) at the
// top, then the messages they sent, each opening its message in the chat, then the Library items
// they added as tiles, and Message <first name>. Their People page shows the same sections, and its messages open in the chat too.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none&relay=up&people&dms&personpanel&library=demo';

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => (new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort()));
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  // Priya's pill on her chat line opens her panel beside the chat.
  const pill = page.locator('.person-pill', { hasText: 'Priya Nair' }).first();
  await pill.waitFor({ timeout: 15_000 });
  await pill.click();
  const panel = page.locator('aside.person-panel');
  await panel.waitFor();
  assert.equal(await panel.locator('.side-panel-head h3').innerText(), 'Priya Nair');
  assert.equal(await pill.getAttribute('aria-pressed'), 'true');
  const order = await panel.locator('.person-details > *').evaluateAll((els) => els.map((el) => el.className));
  assert.deepEqual(order, ['person-head', 'person-section person-needs', 'person-section person-only', 'person-section person-messages', 'person-section person-library', 'btn primary person-message']);

  // Needs Priya starts open and lists AP's question to her; Only Priya can do starts closed.
  const needs = panel.locator('details.person-needs');
  assert.equal(await needs.evaluate((d) => d.open), true);
  assert.equal(await panel.locator('details.person-only').evaluate((d) => d.open), false);
  assert.match(await needs.locator('summary').innerText(), /^Needs Priya Nair\s*1$/);
  assert.match(await needs.locator('.person-row').innerText(), /from your address or the team's/);

  // Her messages, newest first.
  const sent = panel.locator('.person-messages .person-row');
  assert.equal(await sent.count(), 2);
  assert.match(await sent.nth(0).innerText(), /Draft the welcome email/);
  assert.match(await sent.nth(1).innerText(), /onboarding copy pass/);

  // Her Library items as tiles, not the host's.
  const tiles = panel.locator('.person-library .lib-tile');
  await tiles.first().waitFor({ timeout: 15_000 });
  assert.deepEqual(await tiles.allInnerTexts().then((t) => t.map((x) => x.split('\n').at(-1))), ['Welcome screen draft.png', 'Copy notes']);
  assert.equal(await panel.locator('.person-message').innerText(), 'Message Priya');
  await page.screenshot({ path: join(output, `person-panel${tag}.png`) });

  // Opening Only Priya can do stays open across the page's redraws.
  await panel.locator('details.person-only summary').click();
  await page.waitForTimeout(6000);
  assert.equal(await panel.locator('details.person-only').evaluate((d) => d.open), true);
  await page.screenshot({ path: join(output, `person-panel-only-open${tag}.png`) });

  // A message row shows that message in the chat.
  await sent.nth(1).click();
  await page.locator('[data-msg="01MSGDMPRIYA"].shown').waitFor({ timeout: 10_000 });

  // Message Priya opens the direct message beside the chat in its place.
  await panel.locator('.person-message').click();
  await page.locator('aside.dm-panel').waitFor();
  assert.equal(await panel.count(), 0);

  await page.locator('.dm-panel .side-panel-close').click();

  // People → Priya's page shows the same sections under her roles.
  await page.evaluate(async () => {
    const { setMode } = await import('/src/app.ts');
    setMode({ kind: 'people', person: 'id:m0' });
  });
  const pageView = page.locator('main.person-page');
  await pageView.waitFor();
  const details = pageView.locator('section.person-details');
  await details.locator('details.person-needs').waitFor({ timeout: 15_000 });
  assert.match(await details.locator('details.person-needs summary').innerText(), /^Needs Priya Nair/);
  assert.equal(await details.locator('details.person-only').count(), 1);
  assert.equal(await details.locator('.person-messages .person-row').count(), 2);
  await details.locator('.person-library .lib-tile').first().waitFor({ timeout: 15_000 });
  assert.equal(await details.locator('.person-message').innerText(), 'Message Priya');
  await page.screenshot({ path: join(output, `person-people-page${tag}.png`), fullPage: true });

  // Pressing one of her messages there leaves People and shows that message in the chat, and so
  // does the question waiting on her.
  for (const [row, id] of [['.person-messages .person-row >> nth=1', '01MSGDMPRIYA'], ['.person-needs .person-row', null]]) {
    await details.locator(row).click();
    await page.locator(id ? `[data-msg="${id}"].shown` : '[data-msg].shown').first().waitFor({ timeout: 3000 });
    assert.equal(await pageView.count(), 0);
    await page.screenshot({ path: join(output, `person-message-shown-${id ? 'sent' : 'asked'}${tag}.png`) });
    await page.evaluate(async () => {
      const { setMode } = await import('/src/app.ts');
      setMode({ kind: 'people', person: 'id:m0' });
    });
    await details.locator('details.person-needs').waitFor({ timeout: 15_000 });
  }

  // The owner's own page: Needs you and Only you can do, the pictures this Mac added, and no Message.
  await page.evaluate(async () => {
    const { setMode } = await import('/src/app.ts');
    setMode({ kind: 'people', person: 'you' });
  });
  const mine = page.locator('main.person-page section.person-details');
  await mine.locator('details.person-needs').waitFor({ timeout: 15_000 });
  assert.match(await mine.locator('details.person-needs summary').innerText(), /^Needs you/);
  assert.match(await mine.locator('details.person-only summary').innerText(), /^Only you can do/);
  await mine.locator('.person-library .lib-tile img').first().waitFor({ timeout: 15_000 });
  assert.equal(await mine.locator('.person-message').count(), 0);
  await page.screenshot({ path: join(output, `person-people-page-you${tag}.png`), fullPage: true });

  assert.deepEqual(errors, []);
  console.log('person panel check passed');
} finally {
  await browser.close();
}
