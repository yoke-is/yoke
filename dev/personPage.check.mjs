// Headless check of a person's page: People lists everyone, a name opens that person's page under
// Project › People › Name, People in the breadcrumb goes back, and a person's @mention in the chat
// opens their page too.
//   python3 scripts/check-ui.py -- node dev/personPage.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?people&mentioned&relay=up&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.locator('nav.side');
  const crumb = page.locator('nav[aria-label="Breadcrumb"]');

  await side.getByRole('button', { name: 'People', exact: true }).click();
  const names = page.locator('main.directory .dir-person-name');
  await names.nth(1).waitFor();
  const listed = await names.allTextContents();
  await page.screenshot({ path: `${out}/1-people.png` });

  const who = listed[1];
  await names.nth(1).click();
  await page.locator('main.person-page').waitFor();
  assert.equal(await page.locator('main.person-page section.dir-person').count(), 1);
  assert.match(await crumb.textContent(), new RegExp(`› People › ${who}$`));
  assert.equal(await crumb.locator('[aria-current="page"]').textContent(), who);
  // What they shipped is right under their name, above their roles and agents.
  await page.locator('main.person-page .ship-graph').waitFor();
  const top = (sel) => page.locator(`main.person-page ${sel}`).first().evaluate((el) => el.getBoundingClientRect().top);
  const [name, graph, roles] = [await top('h2'), await top('.ship-graph'), await top('.dir-roles')];
  assert.ok(name < graph && graph < roles, `name ${name}, graph ${graph}, roles ${roles}`);
  await page.screenshot({ path: `${out}/2-person-page.png` });

  await crumb.getByRole('button', { name: 'People', exact: true }).click();
  await page.locator('main.directory:not(.person-page)').waitFor();
  assert.deepEqual(await names.allTextContents(), listed);

  // The chat's mention of a person opens their side panel beside the chat.
  await crumb.getByRole('button', { name: 'Yoke', exact: true }).click();
  const mention = page.locator('.msg button.person-mention').first();
  await mention.waitFor();
  const mentioned = await mention.getAttribute('aria-description');
  await page.screenshot({ path: `${out}/3-chat-mention.png` });
  await mention.click();
  const panel = page.locator('aside.person-panel');
  await panel.waitFor();
  assert.equal(await page.locator('main.person-page').count(), 0, 'the chat stays in place');
  // The mock's chat mentions the viewer: their own panel, so it says what needs them.
  assert.match(await panel.locator('details.person-needs summary').innerText(), /^Needs you/);
  await page.screenshot({ path: `${out}/4-mention-opens-panel.png` });

  assert.deepEqual(errors, []);
  console.log(`People: ${listed.join(', ')}; opened ${who}, then ${mentioned} from a mention`);
} finally {
  await browser.close();
}
