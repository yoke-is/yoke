// Headless check: Invite people is an add-person icon beside People in the sidebar and a button at the
// top right of the People page, and a plus after the people in the project's bar; each opens the
// project's invite. The bar's people are humans only: no agent's name or backend mark is there.
//   python3 scripts/check-ui.py -- node dev/invitePeople.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&signedin=1&silent=1&update=none&members=3`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.app-bar').first().waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/invite${tag}-chat.png` });
  await page.locator('.side').screenshot({ path: `${out}/invite${tag}-sidebar.png` });
  const strip = await page.locator('.app-bar').evaluate((bar) => ({
    people: [...bar.querySelectorAll('.member-avatar-open')].map((b) => b.getAttribute('aria-label')),
    agents: bar.querySelectorAll('.kind, .meta').length,
    plus: bar.querySelectorAll('.bar-invite[aria-label="Invite people"]').length,
  }));
  const sideIcon = page.locator('.side .people-row button.people-invite');
  const hasIcon = await sideIcon.count();
  console.log(JSON.stringify({ strip, hasIcon }));
  assert.ok(strip.people.length >= 2, 'the bar shows the people in the project');
  assert.equal(strip.agents, 0, 'the bar shows no agent');
  assert.equal(strip.plus, 1, 'a plus follows the people');
  assert.ok(await page.locator('main.chat, aside.panel').locator('.kind svg').count() > 0, 'the Agents panel keeps its backend icons');
  assert.equal(hasIcon, 1, 'an add-person icon sits beside People in the sidebar');
  assert.equal(await sideIcon.getAttribute('aria-label'), 'Invite people');

  const dialog = page.getByRole('dialog', { name: /^Share the .+ project$/ });
  await page.locator('.app-bar .bar-invite').focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await sideIcon.click();
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });

  await page.locator('.side button.add', { hasText: 'People' }).click();
  const pageButton = page.locator('.app-bar button.page-invite');
  await pageButton.waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/invite${tag}-people.png` });
  assert.equal(await pageButton.textContent(), 'Invite people');
  const wideWord = await pageButton.locator('.bar-word').evaluate((w) => w.getBoundingClientRect().width);
  assert.ok(wideWord > 0, `the button shows its word in a 1280px window (${wideWord}px)`);
  await pageButton.click();
  await dialog.waitFor();
  await page.screenshot({ path: `${out}/invite${tag}-dialog.png` });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  // At the window's minimum width the button keeps its icon and name, drops its word, and the bar fits.
  await page.setViewportSize({ width: 760, height: 820 });
  await page.waitForTimeout(300);
  const narrow = await page.evaluate(() => {
    const bar = document.querySelector('.app-bar');
    const b = bar.querySelector('button.page-invite');
    return { scroll: bar.scrollWidth, client: bar.clientWidth, word: b.querySelector('.bar-word').getBoundingClientRect().width, label: b.getAttribute('aria-label'), w: b.getBoundingClientRect().width };
  });
  console.log(JSON.stringify({ narrow }));
  await page.screenshot({ path: `${out}/invite${tag}-people-760.png`, clip: { x: 0, y: 0, width: 760, height: 70 } });
  assert.ok(narrow.scroll <= narrow.client, `the People bar fits at 760px (${narrow.scroll} in ${narrow.client})`);
  assert.equal(narrow.word, 0, 'the button drops its word in a narrow bar');
  assert.ok(narrow.w > 0 && narrow.label === 'Invite people', 'the button keeps its icon and name');
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
