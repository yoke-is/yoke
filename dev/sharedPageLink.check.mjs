// A link for several people to a private page, in In Use: making one, who is in by it as plain text, each
// question before its press, what each press leaves, and where the keyboard goes, by keyboard and by mouse.
// Run: python3 scripts/check-ui.py -- node dev/sharedPageLink.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
const out = process.argv[2];
const run = async (engine, browser, width, colorScheme) => {
  const page = await browser.newPage({ viewport: { width, height: width < 500 ? 1700 : 1000 }, colorScheme });
  const open = async (links) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none&links=${links}`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => (await import('/src/app.ts')).setView('shipped'));
    await page.locator('.shipped-open').first().click();
    await page.locator('.shipped-way').first().waitFor();
  };
  const at = (text) => page.waitForFunction((is) => document.activeElement?.textContent === is, text);
  const redraw = () => page.evaluate(async () => (await import('/src/app.ts')).render());
  const people = page.locator('.shipped-people'), ask = people.locator('.ask-link');
  const shot = async (name) => {
    assert.deepEqual(await people.evaluate((box) => [...box.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > box.getBoundingClientRect().right + 1).map((el) => el.textContent)), [], `${name} fits`);
    if (out) await page.screenshot({ path: `${out}/${name}-${engine}-${width}-${colorScheme}.png` });
  };
  /** Open a question by keyboard, redraw under it, press Cancel, then answer it with a mouse. */
  const answer = async (label, yes, name) => {
    const button = people.getByRole('button', { name: label, exact: true });
    await button.evaluate((el) => el.focus());
    await page.keyboard.press('Enter');
    await at('Cancel');
    await redraw();
    await at('Cancel');
    await shot(name);
    await page.keyboard.press('Enter');
    await page.waitForFunction((is) => document.activeElement?.ariaLabel === is, label);
    // The second click of a double-click lands on the question, never on its answer.
    await button.dblclick();
    await ask.getByRole('button', { name: yes }).click();
    await ask.waitFor({ state: 'detached' });
  };
  await open('shared');
  const row = people.locator('.shipped-shared > span');
  assert.match(await row.innerText(), /^Press list · 3 people in · 21 of 25 places left · open until /);
  assert.match(await people.locator('.shipped-shared li').nth(1).innerText(), /^<b>Sam<\/b>/);
  await shot('list');
  const label = (name) => people.getByRole('button', { name }).getAttribute('aria-label');
  await answer(await label(/^Remove Ada Park/), 'Remove', 'person');
  await people.getByText('Removed Ada Park.').waitFor();
  await answer('Stop new people on Press list', 'Stop new people', 'stop');
  await people.getByText('Press list · 2 people in · closed to new people').waitFor();
  await answer('Remove the link Press list', 'Remove link', 'remove');
  await row.waitFor({ state: 'detached' });
  await open('old');
  await people.getByRole('button', { name: 'Secret link' }).click();
  await people.getByRole('button', { name: 'Several people' }).click();
  await people.getByLabel('What do you call it?').fill('Press list');
  await shot('form');
  await people.getByRole('button', { name: 'Copy link' }).click();
  await people.getByText("Links for several people aren't available yet.").waitFor();
  await page.close();
};
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    await Promise.all([1280, 390].flatMap((width) => ['light', 'dark'].map((scheme) => run(engine.name(), browser, width, scheme))));
  } finally { await browser.close(); }
  console.log(`ok: a link for several people in ${engine.name()}, at 1280 and 390 px, light and dark`);
}
