// Headless check: a Mac in one shared project joins a second without leaving the first, works in
// both, and leaves one while the other stays.
//   python3 scripts/check-ui.py --base origin/main -- node dev/severalSharedProjects.check.mjs [OUT_DIR] [chromium|webkit]
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { openProjectMenu, openProjectSettings } from './projectMenu.mjs';

const out = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'several-shared-'));
const kind = process.argv[3] ?? 'chromium';
const tag = process.env.SHOT_TAG ? `${process.env.SHOT_TAG}-` : '';
mkdirSync(out, { recursive: true });
const browser = await (kind === 'webkit' ? webkit : chromium).launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['joined', '1'], ['invite', '2'], ['signedin', '1'], ['silent', '1'], ['relay', 'up'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const shot = (name) => page.screenshot({ path: join(out, `${kind}-${tag}${name}.png`) });
  const title = (name) => page.locator('.app-bar h1', { hasText: name }).waitFor();
  const shared = async () => {
    await openProjectMenu(page);
    return page.locator('nav.side .projects > li').filter({ hasText: 'Shared by' }).locator('.name-text').allTextContents();
  };
  const open = async (name) => {
    await openProjectMenu(page);
    await page.locator('nav.side .projects .proj').filter({ has: page.locator('.name-text', { hasText: name }) }).click();
    await title(name);
  };
  const say = async (words) => {
    await page.locator('.composer-wrap .vc-text').first().click();
    await page.keyboard.type(words);
    await page.locator('.composer-wrap .vc-send').first().click();
    await page.locator('main').getByText(words).first().waitFor();
  };

  // The invite this Mac was opened with, to a second project.
  const link = page.locator('main textarea[name=link]');
  await page.waitForTimeout(500);
  await shot('1-second-invite');
  await link.waitFor();
  assert.match(await link.inputValue(), /b{32}/);
  await page.locator('main').getByRole('button', { name: 'Join', exact: true }).click();
  await title('Lantern');
  assert.deepEqual(await shared(), ['Shared project', 'Lantern']);
  await shot('2-both-listed');

  await open('Lantern');
  await say('Only for the second project');
  await open('Shared project');
  assert.equal(await page.locator('main').getByText('Only for the second project').count(), 0);
  await say('Only for the first project');
  await shot('3-first-still-works');
  await open('Lantern');
  assert.equal(await page.locator('main').getByText('Only for the first project').count(), 0);
  await page.locator('main').getByText('Only for the second project').first().waitFor();

  await openProjectSettings(page);
  await page.getByRole('button', { name: 'Leave project…' }).click();
  await page.getByRole('button', { name: 'Leave project', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.app-bar h1')?.textContent !== 'Lantern');
  assert.deepEqual(await shared(), ['Shared project']);
  await shot('4-left-one');
  await open('Shared project');
  await say('Still here after leaving the other');
  assert.deepEqual(errors, []);
  await page.close();

  // With no Inbox here, an Approve owed in the project that isn't on screen is said on that project's status.
  const owed = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  owed.setDefaultTimeout(8000);
  owed.on('pageerror', (e) => errors.push(e.message));
  url.searchParams.delete('joined');
  for (const [k, v] of [['mode', 'guest'], ['access', 'owner'], ['agentasks', '1']]) url.searchParams.set(k, v);
  await owed.goto(url.href);
  await owed.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await owed.locator('main').getByRole('button', { name: 'Join', exact: true }).click();
  await owed.locator('.app-bar h1', { hasText: 'Lantern' }).waitFor();
  await owed.locator('.project-switch .need-mark').waitFor();
  await owed.screenshot({ path: join(out, `${kind}-${tag}5-approve-owed-elsewhere.png`) });
  await openProjectMenu(owed);
  const first = owed.locator('nav.side .projects .proj').first();
  const why = () => first.locator('.mono').getAttribute('aria-label');
  // A blocked agent makes the mock's project red too, so it is the reason that tells.
  assert.match(await why(), /^Status red: .*Kim Lee/);
  await first.click();
  const cards = owed.locator('.agent-ask');
  await cards.first().getByRole('button', { name: 'Approve' }).click();
  await owed.waitForFunction(() => document.querySelectorAll('.agent-ask').length === 1);
  await openProjectMenu(owed);
  assert.doesNotMatch(await why(), /Kim Lee/);
  assert.deepEqual(errors, []);
  console.log(`${kind}: joined a second shared project, wrote in both, left one; shots in ${out}`);
} finally {
  await browser.close();
}
