// Headless check: Join pressed by keyboard keeps focus while it joins, and has it after a refusal
// and after Escape closes the Sign in step that an ended session opened, in Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/joinKeepsFocus.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const why of ['refused', 'session ended']) {
      const at = `${engine.name()}, ${why}`;
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
      page.setDefaultTimeout(15_000);
      const errors = [];
      page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
      await page.goto(`${process.env.YOKE_MOCK_URL}?mode=fresh&relay=up&update=none&signedin=1&invite=1&joinerror=not_member`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      // The join waits until the check lets it go, then fails.
      await page.evaluate(async (ended) => {
        await (await import('/src/signin.ts')).loadPerson();
        const ipc = window.__TAURI_INTERNALS__;
        const invoke = ipc.invoke;
        window.joins = 0;
        const held = new Promise((r) => { window.letGo = r; });
        ipc.invoke = async (cmd, ...rest) => {
          if (cmd === 'guest_join') {
            window.joins++;
            await held;
            if (ended) throw { kind: 'auth', message: 'signed out; sign in again' };
          }
          return invoke(cmd, ...rest);
        };
      }, why === 'session ended');
      const focused = () => page.evaluate(() => (document.activeElement === document.body ? 'the page' : document.activeElement.textContent));

      await page.getByRole('button', { name: 'Join', exact: true }).focus();
      await page.keyboard.press('Enter');
      const joining = page.getByRole('button', { name: 'Joining…', exact: true });
      await joining.waitFor();
      assert.equal(await focused(), 'Joining…', `${at}: the button keeps focus while it joins`);
      assert.equal(await joining.isDisabled(), true, `${at}: it is announced as unavailable`);
      assert.deepEqual(await joining.evaluate((b) => [getComputedStyle(b).opacity, getComputedStyle(b).cursor]), ['0.55', 'default'], `${at}: it looks disabled`);
      if (out) await page.screenshot({ path: `${out}/joining-${engine.name()}.png` });
      await page.keyboard.press('Enter');
      await page.evaluate(() => window.letGo());

      if (why === 'refused') {
        await page.locator('.first-run-join .error').filter({ hasText: "This link can't let your Yoke account in." }).waitFor();
      } else {
        const step = page.getByRole('dialog', { name: 'Sign up or log in' });
        await step.waitFor();
        await page.getByRole('button', { name: 'Join', exact: true, includeHidden: true }).waitFor();
        await page.keyboard.press('Escape');
        await step.waitFor({ state: 'detached' });
      }
      assert.equal(await focused(), 'Join', `${at}: focus is on Join`);
      assert.equal(await page.evaluate(() => window.joins), 1, `${at}: a press while it joins does nothing`);
      if (out) await page.screenshot({ path: `${out}/${why.replace(' ', '-')}-${engine.name()}.png` });
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log(`${engine.name()}: ok`);
  } finally {
    await browser.close();
  }
}

const results = await Promise.allSettled([chromium, webkit].map(run));
const failed = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
for (const e of failed) console.log(`FAILED: ${e.message}`);
if (failed.length) throw failed[0];
