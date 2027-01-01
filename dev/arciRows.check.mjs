// Headless check: a task's and an epic's panel both show the four ARCI rows above Details, each
// with its letter alone (its word is left to screen readers); a chosen person is a pill whose x shows on hover, and a row's name box shows
// only once it is empty, also after its last name is removed.
//   python3 scripts/check-ui.py -- node dev/arciRows.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const before = tag === 'before';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const view = (page, name) => page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), name);
const still = async (page) => {
  // The panel redraws as the task's details arrive; wait until it holds still.
  let last = '';
  for (let i = 0; i < 40; i++) {
    const now = await page.locator('.drawer').innerHTML().catch(() => '');
    if (now && now === last) return;
    last = now;
    await page.waitForTimeout(150);
  }
};
const rows = (page) => page.locator('.drawer .arci-rows > .arci-row').evaluateAll((els) => els.map((r) => ({
  letter: r.querySelector('.arci')?.textContent ?? '',
  label: r.querySelector('.arci-row-label')?.textContent ?? '',
  pills: [...r.querySelectorAll('.person-pill-chip')].map((p) => p.querySelector('.arci-person')?.textContent ?? ''),
  box: !!r.querySelector('input.task-person-input'),
})));
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none&relay=up`);
  await page.locator('html[data-mock-ready] .window').waitFor();
  await view(page, 'board');

  // A task.
  await page.locator('main.board .card:not(.epic-card)').first().click();
  await page.locator('.drawer .task-assignee').waitFor();
  await still(page);
  await page.locator('.drawer').screenshot({ path: `${out}/arci-task-${tag}.png` });
  if (before) {
    await page.locator('main.board .lane .card.epic-card').first().click();
    await still(page);
    await page.locator('.drawer').screenshot({ path: `${out}/arci-epic-${tag}.png` });
    console.log('ok (before shots)', { out });
    process.exit(0);
  }
  const task = await rows(page);
  console.log('task', task);
  assert.deepEqual(task.map((r) => [r.letter, r.label]), [['A', 'Accountable'], ['R', 'Responsible'], ['C', 'Consult'], ['I', 'Inform']]);
  // The words take no room, and a screen reader still hears them.
  const room = await page.locator('.drawer .arci-row').evaluateAll((els) => els.map((r) => {
    const word = r.querySelector('.arci-row-label').getBoundingClientRect();
    return [word.width <= 1, Math.round(r.querySelector('.arci-row-value').getBoundingClientRect().left - r.querySelector('.arci').getBoundingClientRect().right)];
  }));
  assert.deepEqual(room, [[true, 8], [true, 8], [true, 8], [true, 8]]);
  const heard = await page.locator('.drawer .arci-rows').ariaSnapshot();
  for (const word of ['Accountable', 'Responsible', 'Consult', 'Inform']) assert.match(heard, new RegExp(`group "${word}"`));
  // The rows sit above the card's chat, under a heading of their own.
  assert.equal(await page.locator('.drawer .arci-rows > h3').textContent(), 'ARCI');
  assert.equal(await page.locator('.drawer .task-meta:has(.arci-rows) + .task-chat').count(), 1);
  for (const r of task) assert.equal(r.box, r.pills.length === 0, `${r.label}: a name box only when nobody is chosen`);
  assert.equal(await page.locator('.drawer').getByText('nobody yet').count(), 0);

  // Pick someone to Consult, then hover their pill for its x.
  const consult = page.locator('.drawer .arci-row-c');
  await consult.locator('input.task-person-input').click();
  await consult.locator('.task-people-option').first().waitFor();
  assert.ok(await consult.locator('.task-people-option .member-avatar, .task-people-option .avatar').count() > 0, 'the picker lists people with their faces');
  await page.locator('.drawer').screenshot({ path: `${out}/arci-task-picker.png` });
  await consult.locator('.task-people-option').first().click();
  await still(page);
  assert.equal(await consult.locator('.person-pill-chip').count(), 1);
  // The box stays open for the next name until it is left empty.
  assert.equal(await consult.locator('input.task-person-input').evaluate((e) => e === document.activeElement), true, 'the box stays open after a pick');
  await consult.locator('input.task-person-input').blur();
  await still(page);
  assert.equal(await consult.locator('input.task-person-input').count(), 0, 'no name box once someone is chosen and the box is left');
  const pill = consult.locator('.person-pill-chip').first();
  await pill.hover();
  const x = pill.locator('.arci-remove');
  assert.equal(await x.evaluate((e) => getComputedStyle(e).opacity), '1');
  await page.locator('.drawer').screenshot({ path: `${out}/arci-task-filled-hover.png` });
  await x.click();
  await still(page);
  // After the last name goes, the row stays a row, now with its name box.
  const after = await rows(page);
  assert.deepEqual(after.find((r) => r.letter === 'C'), { letter: 'C', label: 'Consult', pills: [], box: true });
  assert.deepEqual(after.map((r) => r.letter), ['A', 'R', 'C', 'I']);
  await page.locator('.drawer').screenshot({ path: `${out}/arci-task-removed.png` });

  // Accountable always names someone: its x opens the box without changing anything, and Escape
  // puts the person back.
  const acc = page.locator('.drawer .arci-row-a');
  await acc.locator('.person-pill-chip').hover();
  await page.locator('.drawer').screenshot({ path: `${out}/arci-task-accountable-hover.png` });
  await acc.locator('.arci-remove').click();
  await acc.locator('input.task-person-input').waitFor();
  assert.equal(await acc.locator('input.task-person-input').evaluate((e) => e === document.activeElement), true, 'the box takes focus');
  assert.equal(await acc.locator('.person-pill-chip').count(), 0);
  // No suggestions are open, so one Escape closes the box.
  await page.keyboard.press('Escape');
  await acc.locator('.person-pill-chip').waitFor();
  assert.equal(await acc.locator('input.task-person-input').count(), 0);

  // An epic.
  await page.locator('main.board .lane .card.epic-card').first().click();
  await page.locator('.drawer .arci-rows').waitFor();
  await still(page);
  const epic = await rows(page);
  console.log('epic', epic);
  assert.deepEqual(epic.map((r) => [r.letter, r.label]), [['A', 'Accountable'], ['R', 'Responsible'], ['C', 'Consult'], ['I', 'Inform']]);
  await page.locator('.drawer').screenshot({ path: `${out}/arci-epic.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
