// Headless check: an agent's Markdown link to a document in the project's folder reads as a link and
// opens the document over the window, as does one to code or with a line number; one that isn't
// there says so; file:// stays text.
//   python3 scripts/check-ui.py -- node dev/documentLink.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

for (const [name, engine] of Object.entries({ chromium, webkit })) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&doclinks`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const message = page.locator('.thread .msg').filter({ hasText: 'The evaluation is written up in' }).last();
    await message.waitFor();
    await message.screenshot({ path: `${out}/document-link-message-${name}${tag}.png` });
    const words = await message.innerText();
    assert.doesNotMatch(words, /\/Users\/ada/, 'the path is not shown as literal Markdown');
    assert.match(words, /\[this one\]\(file:\/\/\/etc\/notes\.md\)/, 'file:// stays text');

    const link = message.getByRole('link', { name: 'autonomy-by-role-evaluation.md' });
    await link.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'autonomy-by-role-evaluation.md' });
    await dialog.getByRole('cell', { name: 'Intern' }).waitFor();
    const nested = await dialog.getByRole('link', { name: 'the plan' }).evaluate((el) => {
      const s = getComputedStyle(el);
      return [s.cursor, s.textDecorationLine];
    });
    assert.deepEqual(nested, ['pointer', 'underline'], 'a link in the document looks like one');
    await page.screenshot({ path: `${out}/document-link-open-${name}${tag}.png` });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await link.evaluate((el) => el === document.activeElement), true, 'focus is back on the link');

    await message.getByRole('link', { name: 'caps.ts:12' }).click();
    const code = page.getByRole('dialog', { name: 'caps.ts' });
    assert.match(await code.locator('pre').innerText(), /\*never\* raise one\.\nexport const caps/, 'code is shown as written');
    await page.screenshot({ path: `${out}/document-link-code-${name}${tag}.png` });
    await page.keyboard.press('Escape');
    await code.waitFor({ state: 'detached' });

    await message.getByRole('link', { name: 'step 3' }).click();
    const plan = page.getByRole('dialog', { name: 'plan.md' });
    await plan.getByRole('cell', { name: 'Intern' }).waitFor();
    await page.keyboard.press('Escape');
    await plan.waitFor({ state: 'detached' });

    await message.getByRole('link', { name: 'older draft' }).click();
    const missing = page.getByRole('dialog', { name: 'gone.md' });
    assert.equal(await missing.getByRole('alert').innerText(), "There is no such document in the project's folder.");
    await page.screenshot({ path: `${out}/document-link-missing-${name}${tag}.png` });
    await missing.getByRole('button', { name: 'Close' }).click();
    await missing.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    console.log('ok', name);
  } finally {
    await browser.close();
  }
}
