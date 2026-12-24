// Headless check: Help's Send DM lets the person pick who to write to. It starts on the founder; To
// lists the Yoke team, everyone let in to a project, and Yourself. A message to a person in a project
// is delivered over it, one to yourself is kept on this Mac, and words typed to one never move to another.
//   python3 scripts/check-ui.py -- node dev/sendDmTo.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
try {
  for (const colorScheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none&relay=up&members=2`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
    if (colorScheme === 'dark') await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      app.setMode({ kind: 'view' });
      app.setView('chat');
      await (await import('/src/chat.ts')).startHelp(app.selectedProject());
    });
    await page.locator('.help-offers').last().getByRole('button', { name: 'Send DM' }).click();
    const panel = page.locator('.dm-panel');
    const to = panel.getByLabel('To', { exact: true });
    const box = panel.locator('textarea');
    const heading = panel.locator('.side-panel-head h3');
    const chosen = () => to.evaluate((s) => s.selectedOptions[0].textContent);

    await to.waitFor();
    await heading.filter({ hasText: 'DROdio' }).waitFor();
    assert.equal(await chosen(), 'DROdio');
    assert.equal(await box.inputValue(), 'Hey @DROdio, I wanted to share this with you...');
    const groups = await to.locator('optgroup').evaluateAll((gs) => gs.map((g) => [g.label, [...g.children].map((o) => o.textContent)]));
    assert.deepEqual(groups.map(([l]) => l), ['Yoke team', 'People in your projects', 'Only on this Mac']);
    assert.deepEqual(groups[1][1].map((x) => x.split(' · ')[0]), ['Priya Nair', 'Sam Ortiz'], 'the two let in, not the one still waiting');
    assert.deepEqual(groups[2][1], ['Yourself']);
    await page.screenshot({ path: `${out}/send-dm-1-founder-${colorScheme}.png` });

    // A person in a project: their conversation, delivered over the project.
    await box.fill('Only for the founder.');
    await to.selectOption({ label: groups[1][1][1] });
    await heading.filter({ hasText: 'Sam Ortiz' }).waitFor();
    assert.equal(await box.inputValue(), '');
    assert.ok(await box.evaluate((b) => b === document.activeElement), 'the caret is in the new box');
    await page.keyboard.type('Lunch on Friday?');
    await page.keyboard.press('Enter');
    await panel.locator('.dm-status', { hasText: /^Delivered$/ }).waitFor({ timeout: 20_000 });
    await panel.screenshot({ path: `${out}/send-dm-2-person-${colorScheme}.png` });

    // Yourself: kept here, with nothing about delivery, and Delete with its Undo.
    await to.selectOption({ label: 'Yourself' });
    await heading.filter({ hasText: 'Yourself' }).waitFor();
    await box.fill('Ask about the Friday release.');
    await box.press('Enter');
    const note = panel.locator('.dm-text', { hasText: 'Ask about the Friday release.' });
    await note.waitFor();
    assert.equal(await box.inputValue(), '');
    assert.equal(await panel.locator('.dm-status').count(), 0);
    await panel.screenshot({ path: `${out}/send-dm-3-yourself-${colorScheme}.png` });
    await panel.getByRole('button', { name: 'Delete notes' }).click();
    await note.waitFor({ state: 'detached' });
    await panel.getByRole('button', { name: 'Undo' }).click();
    await note.waitFor();

    // To someone in the same project and back: To names whose panel it is.
    await to.selectOption({ label: groups[1][1][1] });
    await heading.filter({ hasText: 'Sam Ortiz' }).waitFor();
    await to.selectOption({ label: 'Yourself' });
    await heading.filter({ hasText: 'Yourself' }).waitFor();
    assert.equal(await chosen(), 'Yourself');

    // Back to the founder: the words written for them are still there.
    await to.selectOption({ label: 'DROdio' });
    await heading.filter({ hasText: 'DROdio' }).waitFor();
    assert.equal(await box.inputValue(), 'Only for the founder.');
    await panel.getByRole('button', { name: /^Close/ }).click();
    await panel.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok', { out });
} finally {
  await browser.close();
}
