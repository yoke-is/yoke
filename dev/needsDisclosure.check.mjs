// Headless check: Needs you and Only you can do start open in the Inbox, and Needs you in a task's
// panel; each heading opens and closes its section, a closed one still shows its count, and
// the choice survives the Inbox's redraws.
//   python3 scripts/check-ui.py -- node dev/needsDisclosure.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const task = 'yoke-staging';
const beads = [{ id: task, title: 'Ship the staging build', status: 'open', issue_type: 'task', priority: 1, assignee: 'eng1', labels: ['needs-you'] }];
const note = 'Unblock:\nThe blocker: Staging still serves yesterday’s build.\nProposed fix: Deploy the build that passed the smoke checks.\nWhat you can do: Approve the staging deploy.';
const expanded = (section) => section.locator('.needs-toggle').getAttribute('aria-expanded');

async function inbox(browser, errors) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?asks&hands&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
  const needs = page.locator(".inbox section[aria-label='Needs you']");
  const hands = page.locator(".inbox section[aria-label='Only you can do']");
  await needs.locator('.inbox-item').first().waitFor();
  await hands.locator('h2').waitFor();
  await page.screenshot({ path: `${out}/1-inbox-default${tag}.png`, fullPage: true });
  if (tag === '-before') return;
  assert.equal(await expanded(needs), 'true', 'Needs you starts open');
  assert.equal(await expanded(hands), 'true', 'Only you can do starts open');
  await hands.locator('[data-hands-id]').first().waitFor();
  await hands.locator('.needs-toggle').click();
  assert.match(await hands.locator('h2').textContent(), /^Only you can do \d+$/, 'a closed section still shows its count');
  assert.equal(await hands.locator('[data-hands-id]').first().isVisible(), false, 'its items are hidden while closed');

  await hands.locator('.needs-toggle').click();
  await hands.locator('[data-hands-id]').first().waitFor();
  await needs.locator('.needs-toggle').press('Enter');
  await needs.locator('.inbox-item').first().waitFor({ state: 'hidden' });
  // The Inbox redraws on its polls and after a reload; the sections stay as the person left them,
  // and a keyboard toggle keeps its focus through the redraw.
  await page.waitForTimeout(2500);
  assert.equal(await needs.locator('.needs-toggle').evaluate((b) => b === document.activeElement), true, 'focus stays on the toggle');
  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
  await hands.locator('[data-hands-id]').first().waitFor();
  assert.equal(await expanded(needs), 'false');
  await page.screenshot({ path: `${out}/2-inbox-toggled${tag}.png`, fullPage: true });
  await page.close();
}

async function taskPanel(browser, errors) {
  const board = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  board.on('pageerror', (e) => errors.push(e.message));
  const mock = new URL(process.env.YOKE_MOCK_URL);
  await board.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== mock.origin) return route.abort();
    if (url.pathname === '/dev/beads.local.json') return route.fulfill({ json: beads, headers: { etag: '"needs-disclosure"' } });
    return route.continue();
  });
  await board.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await board.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await board.evaluate(async ({ task, note }) => {
    const { call, setView, state } = await import('/src/app.ts');
    await call('bead_write', { id: state.selected, bead: task, write: { kind: 'comment', text: note } });
    setView('board');
  }, { task, note });
  await board.locator(`.card[data-bead-id="${task}"] button.t`).click();
  const unblock = board.locator('.drawer .unblock.needs-you');
  await unblock.locator('.how').waitFor();
  await board.screenshot({ path: `${out}/3-task-default${tag}.png` });
  if (tag === '-before') return;
  assert.equal(await expanded(unblock), 'true', "a task's Needs you starts open");
  await unblock.locator('.needs-toggle').click();
  await unblock.locator('.how').waitFor({ state: 'hidden' });
  await board.screenshot({ path: `${out}/4-task-closed${tag}.png` });
}

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const errors = [];
  await inbox(browser, errors);
  await taskPanel(browser, errors);
  assert.deepEqual(errors, []);
  console.log('ok Needs you and Only you can do start open, and each heading toggles its section');
} finally { await browser.close(); }
