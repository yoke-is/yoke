// python3 scripts/check-ui.py -- node dev/needsYou.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none';
const task = 'yoke-staging';
// Long enough that its Open button is cut short in the 280px panel.
const blocker = 'yoke-smokechecksforthestagingrelease';
const note = [
  'Unblock:',
  'The blocker: Staging still serves yesterday’s build.',
  'Proposed fix: Deploy the build that passed the smoke checks.',
  'What you can do: Approve the staging deploy.',
].join('\n');
const beads = [
  { id: task, title: 'Ship the staging build', status: 'open', issue_type: 'task', priority: 1, assignee: 'eng1', labels: ['needs-you', 'risk:medium'],
    dependencies: [{ depends_on_id: blocker, type: 'blocks' }] },
  { id: blocker, title: 'Record the smoke check results', status: 'open', issue_type: 'task' },
];

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== mockUrl.origin) return route.abort();
    if (url.pathname === '/dev/beads.local.json') return route.fulfill({ json: beads, headers: { etag: '"needs-you"' } });
    return route.continue();
  });
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async ({ task, note }) => {
    const { call, setView, state } = await import('/src/app.ts');
    await call('bead_write', { id: state.selected, bead: task, write: { kind: 'comment', text: note } });
    setView('board');
  }, { task, note });
  await page.locator(`.card[data-bead-id="${task}"] button.t`).click();
  const drawer = page.locator('.drawer');
  const needsYou = drawer.locator('.unblock.needs-you');
  await needsYou.getByRole('button', { name: 'Approve', exact: true }).waitFor();
  // Under the title, after what the task is about.
  assert.ok(await needsYou.evaluate((el) => !el.previousElementSibling || el.previousElementSibling.matches('[data-task-section="description"]')));
  assert.deepEqual(await needsYou.locator('strong').allTextContents(), ['The blocker', 'Proposed fix', 'What you can do']);
  assert.equal(await needsYou.locator('.why').textContent(), 'Staging still serves yesterday’s build.');
  assert.equal(await needsYou.locator('.proposal').textContent(), 'Deploy the build that passed the smoke checks.');
  assert.equal(await needsYou.locator('.how').textContent(), 'Approve the staging deploy.');

  async function checkButtons(cut) {
    const buttons = await needsYou.locator('.unblock-actions button').evaluateAll((nodes) => nodes.map((button) => {
      const range = document.createRange();
      range.selectNodeContents(button);
      const { left, right } = button.getBoundingClientRect();
      const group = button.parentElement.getBoundingClientRect();
      // An ellipsis is a box of its own on the same line, so count line tops, not boxes.
      return { label: button.textContent, title: button.title || null, lines: new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size, fits: left >= group.left - 1 && right <= group.right + 1, cut: button.scrollWidth > button.clientWidth };
    }));
    const open = 'Open task-smokechecksforthestagingrelease';
    assert.deepEqual(buttons, [
      { label: open, title: open, lines: 1, fits: true, cut },
      { label: 'Approve', title: buttons[1].title, lines: 1, fits: true, cut: false },
    ]);
  }

  async function screenshot(name, fromHeader = false) {
    const panel = await drawer.boundingBox();
    const block = await needsYou.boundingBox();
    const top = fromHeader ? (await drawer.locator('.drawer-head').boundingBox()).y - 8 : panel.y;
    const height = Math.ceil(block.y + block.height - top + (fromHeader ? 18 : 54));
    await page.screenshot({ path: join(output, name), clip: { x: panel.x, y: top, width: panel.width, height } });
  }

  await page.evaluate(() => document.fonts.ready);
  await checkButtons(false);
  await screenshot('needs-you.png');

  const resize = await drawer.getByRole('separator', { name: 'Resize the task panel' }).boundingBox();
  await page.mouse.move(resize.x + resize.width / 2, resize.y + 80);
  await page.mouse.down();
  await page.mouse.move(1268, resize.y + 80);
  await page.mouse.up();
  assert.equal(Math.round((await drawer.boundingBox()).width), 280);
  await checkButtons(true);
  await screenshot('needs-you-compact.png', true);

  await needsYou.getByRole('button', { name: 'Approve', exact: true }).click();
  await drawer.locator('.card-comment').getByText('Approved. Go ahead.', { exact: true }).waitFor();
  await needsYou.getByRole('button', { name: 'Approve', exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await needsYou.locator('.how').textContent(), 'Approve the staging deploy.');
  assert.deepEqual(errors, []);
  console.log('Needs you is under the title, its three labels are bold, both buttons fit on one line at 280px with the cut-short Open label in its tooltip, and Approve records the decision.');
} finally {
  await browser.close();
}
