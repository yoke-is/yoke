// The first screen's Log in and its Join with nothing in the box, headless, in Chromium and WebKit:
// Join asks for the link with no sign-in step, signed out or in, and Log in goes to the browser.
//   python3 scripts/check-ui.py -- node dev/firstLogIn.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ? `${process.env.SHOT_TAG}-` : '';

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  const at = engine.name();
  const failures = [];
  const step = async (name, f) => f().catch((e) => failures.push(`${at}, ${name}: ${e.message}`));
  const open = async (query = '', colorScheme = 'light', size = { width: 1280, height: 820 }) => {
    const page = await browser.newPage({ viewport: size, colorScheme });
    page.setDefaultTimeout(8_000);
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=fresh&relay=up&update=none${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('main textarea[name=link]').waitFor();
    return page;
  };
  const shot = (page, name) => page.screenshot({ path: `${out}/${tag}${at}-${name}.png` });
  const dialog = (page) => page.getByRole('dialog', { name: 'Sign up or log in' });
  try {
    for (const [who, query, size] of [['signed-out', ''], ['signed-in', '&signedin=1'], ['signed-out-small', '', { width: 760, height: 520 }]]) await step(`empty box, ${who}`, async () => {
      const page = await open(query, 'light', size);
      await page.getByRole('button', { name: 'Join', exact: true }).click();
      await page.waitForTimeout(1_000);
      await shot(page, `empty-${who}`);
      assert.equal(await dialog(page).count(), 0, 'no sign-in step');
      const said = page.getByText('Paste the invite link you were sent.', { exact: true });
      await said.waitFor();
      const line = await said.boundingBox();
      assert.ok(line.y >= 0 && line.y + line.height <= page.viewportSize().height, 'the words are in view');
      const box = page.locator('textarea[name=link]');
      assert.equal(await box.evaluate((el) => el === document.activeElement), true, 'the box has focus');
      await page.keyboard.type('https://yoke.is/join/r#k=x');
      assert.equal(await box.inputValue(), 'https://yoke.is/join/r#k=x', 'the link can be typed at once');
      await page.close();
    });
    await step('log in', async () => {
      const page = await open();
      const logIn = page.getByRole('main').getByRole('button', { name: 'Log in', exact: true });
      await shot(page, 'welcome');
      await logIn.press('Enter');
      await dialog(page).waitFor();
      await shot(page, 'log-in-waiting');
      await page.getByText("You're signed in as Ana Lee.", { exact: true }).waitFor();
      assert.equal(await dialog(page).count(), 0, 'the step closes');
      assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Start a project', 'the keyboard goes on to the main button');
      await shot(page, 'logged-in');
      await page.close();
    });
    await step('log in, cancelled', async () => {
      const page = await open('', 'dark', { width: 760, height: 520 });
      await page.getByRole('main').getByRole('button', { name: 'Log in', exact: true }).press('Enter');
      await dialog(page).waitFor();
      await page.keyboard.press('Escape');
      await dialog(page).waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Log in', 'focus goes back to Log in');
      await shot(page, 'cancelled-dark-small');
      await page.close();
    });
    await step('a link, signed out', async () => {
      const page = await open();
      await page.locator('textarea[name=link]').fill('https://yoke.is/join/r#k=x');
      await page.getByRole('button', { name: 'Join', exact: true }).click();
      await dialog(page).waitFor();
      await shot(page, 'join-sign-in');
      await page.close();
    });
  } finally {
    await browser.close();
  }
  assert.deepEqual(failures, [], failures.join('\n\n'));
  console.log(`${at}: ok`);
}

const results = await Promise.allSettled([chromium, webkit].map(run));
const failed = results.flatMap((r) => (r.status === 'rejected' ? [r.reason.message] : []));
assert.deepEqual(failed, [], failed.join('\n\n'));
