// Headless check: Send DM from the Help of someone invited to a project. To lists only the people in
// that project, for a Mac that only joined one and for a Mac that also hosts its own.
//   python3 scripts/check-ui.py -- node dev/guestSendDm.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
try {
  for (const [name, query] of [['guest', 'mode=guest'], ['joined', 'joined&relay=up&members=2']]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none&dms&${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const project = await page.evaluate(async () => {
      const { state, select } = await import('/src/app.ts');
      const [{ room }] = state.joined;
      select(room);
      return state.projects.find((p) => p.id === room).name;
    });
    await page.locator('nav.side').getByRole('button', { name: 'Help', exact: true }).click();
    const report = page.getByRole('dialog', { name: 'Report a problem' });
    await report.getByRole('button', { name: 'Send DM' }).waitFor();
    await page.screenshot({ path: `${out}/guest-dm-1-help-${name}.png` });
    await report.getByRole('button', { name: 'Send DM' }).click();
    await report.waitFor({ state: 'detached' });
    const panel = page.locator('.dm-panel');
    // The report gives focus back to what opened it as it closes; the message box takes it from there.
    assert.ok(await panel.locator('textarea').evaluate((box) => box === document.activeElement), 'the caret is in the message box');
    const groups = await panel.getByLabel('To', { exact: true }).locator('optgroup').evaluateAll((gs) => gs.map((g) => [g.label, [...g.children].map((o) => o.textContent)]));
    console.log(name, JSON.stringify(groups));
    assert.deepEqual(groups.map(([l]) => l), ['People in this project']);
    assert.ok(groups[0][1].length && groups[0][1].every((x) => x.endsWith(` · ${project}`)), 'only this project');
    await panel.locator('textarea').fill('Can you look at my task?');
    await panel.locator('textarea').press('Enter');
    await panel.locator('.dm-text', { hasText: 'Can you look at my task?' }).waitFor();
    await page.screenshot({ path: `${out}/guest-dm-2-sent-${name}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
