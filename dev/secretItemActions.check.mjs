// Run with: python3 scripts/check-ui.py -- node dev/secretItemActions.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = new URLSearchParams({ signedin: '1', silent: '1', update: 'none' });
const project = '01SEEDLOCAL';
const turn = '01SHAREFIXTURE';
const otherTurn = '01PRIVATEFIXTURE';
const text = 'Review the launch checklist.';
const reply = 'The launch checklist is ready.';
const width = 1280;
const height = 860;
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: 'light' });
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(({ project, turn, otherTurn, text, reply }) => {
    const at = Date.now() - 120_000;
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify([
      { type: 'sent', id: turn, at, text, to: project, label: 'AD' },
      { type: 'reply', id: turn, at: at + 1000, file: 'progress.md', seq: 1, is_final: false, text: 'Checking the dates.' },
      { type: 'reply', id: turn, at: at + 2000, file: 'answer.md', seq: null, is_final: true, text: reply },
      { type: 'sent', id: otherTurn, at: at + 3000, text: 'Unrelated draft.', to: project, label: 'AD' },
    ]));
  }, { project, turn, otherTurn, text, reply });
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const share = (scope) => scope.getByRole('button', { name: 'Secret link', exact: true });
  const own = page.locator(`.msg.me[data-msg="${turn}"]`);
  await own.waitFor();
  assert.equal(await share(own).count(), 1, 'The host toolbar has a registered publisher');

  // With no publisher for the project, the sent message keeps its original overlay: Copy on the
  // outer corner, Reply, then More inboard.
  await page.evaluate(async () => {
    const { registerSecretItemPublisher } = await import('/src/components/secretLinkButton.ts');
    registerSecretItemPublisher({ canShare: () => false, open() {} });
  });
  await share(own).waitFor({ state: 'detached' });
  await own.hover();
  {
    const [more, reply, copy, bubble] = await Promise.all([
      own.locator('.msg-menu > summary'),
      own.getByRole('button', { name: 'Reply', exact: true }),
      own.getByRole('button', { name: 'Copy message', exact: true }),
      own.locator('.bubble'),
    ].map((locator) => locator.boundingBox()));
    assert.ok(more && reply && copy && bubble, 'Copy, Reply and More are visible without a publisher');
    assert.ok(more.x < reply.x && reply.x < copy.x, 'More, Reply, Copy without a publisher');
    assert.ok(copy.x + copy.width > bubble.x + bubble.width, 'Copy keeps the outer corner without a publisher');
    await page.screenshot({
      path: join(output, 'sent-message-no-publisher.png'),
      clip: { x: Math.max(0, bubble.x - 16), y: Math.max(0, bubble.y - 24), width: Math.min(width - bubble.x + 16, bubble.width + 32), height: Math.min(height - Math.max(0, bubble.y - 24), bubble.height + 40) },
    });
  }

  await page.evaluate(async (project) => {
    const { registerSecretItemPublisher } = await import('/src/components/secretLinkButton.ts');
    const { openSecretShare } = await import('/src/components/secretShare.ts');
    const targets = [];
    let publications = 0;
    const unavailable = async () => {
      publications += 1;
      throw new Error('Publication is unavailable in this layout check.');
    };
    window.secretItems = { targets, publications: () => publications };
    registerSecretItemPublisher({
      canShare: (id) => id === project,
      open(target) {
        targets.push(target);
        openSecretShare({ title: target.title, textBlock: target.text, headers: '' }, {
          createLink: unavailable, setVisibility: unavailable, emailLink: unavailable, revokeLink: unavailable,
        });
      },
    });
  }, project);

  const dialog = page.getByRole('dialog', { name: 'Share a secret link', exact: true });
  const lastTarget = () => page.evaluate(() => window.secretItems.targets.at(-1));
  const closeDialog = async () => {
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  };

  async function messageActions(row) {
    await row.hover();
    const buttons = [
      row.getByRole('button', { name: 'Copy message', exact: true }),
      row.getByRole('button', { name: 'Reply', exact: true }),
      share(row),
      row.locator('.msg-menu > summary'),
    ];
    const boxes = await Promise.all(buttons.map((button) => button.boundingBox()));
    assert.ok(boxes.every(Boolean), 'All four actions are visible');
    const x = boxes.map((box) => box.x);
    assert.ok(x.every((value, i) => i === 0 || value > x[i - 1]), 'Copy, Reply, Secret link, More');
    // The same drawn tip as Copy and Reply, not the browser's title tooltip.
    const drawn = async (button) => {
      await button.hover();
      return button.evaluate((el) => {
        const after = getComputedStyle(el, '::after');
        return { title: el.getAttribute('title'), content: after.content, look: [after.backgroundColor, after.color, after.font, after.borderRadius] };
      });
    };
    const reply = await drawn(buttons[1]);
    const tip = await drawn(share(row));
    assert.deepEqual([tip.title, tip.content], [null, '"Secret link"'], 'The Secret link shows the drawn tip, not a title');
    assert.deepEqual(tip.look, reply.look, 'The Secret link tip looks like Reply\'s');
  }

  async function messageScreenshot(row, filename) {
    await share(row).hover();
    const box = await row.boundingBox();
    const x = Math.max(0, box.x - 16);
    const y = Math.max(0, box.y - 24);
    await page.screenshot({
      path: join(output, filename),
      clip: { x, y, width: Math.min(width - x, box.width + 32), height: Math.min(height - y, box.height + 40) },
    });
  }

  await messageActions(own);
  await messageScreenshot(own, 'sent-message-secret-link.png');
  const received = page.locator(`.msg[data-msg="${turn}#1"]`);
  await messageActions(received);
  await messageScreenshot(received, 'message-secret-link.png');
  await share(received).click();
  await dialog.waitFor();
  const item = await lastTarget();
  assert.deepEqual({ project: item.project, kind: item.kind, id: item.id, text: item.text },
    { project, kind: 'message', id: `${turn}#1`, text: reply });
  await closeDialog();
  await own.hover();
  await share(own).click();
  await dialog.waitFor();
  assert.equal((await lastTarget()).id, turn, 'Sent message uses the turn key');
  assert.equal((await lastTarget()).text, text);
  await closeDialog();

  await page.getByText('Board', { exact: true }).first().click();
  const drawer = page.locator('.drawer');
  const talk = drawer.getByRole('button', { name: 'Write about this in the chat', exact: true });
  async function boardItem(kind, id, title) {
    await share(drawer).waitFor();
    assert.ok(await talk.evaluate((el) => el.previousElementSibling?.getAttribute('aria-label') === 'Secret link'));
    const { x, y, width, height } = await drawer.boundingBox();
    await page.screenshot({
      path: join(output, `${kind}-secret-link.png`),
      clip: { x, y, width, height: Math.min(160, height) },
    });
    await share(drawer).click();
    await dialog.waitFor();
    const item = await lastTarget();
    assert.deepEqual({ project: item.project, kind: item.kind, id: item.id, title: item.title },
      { project, kind, id, title });
    assert.ok(!item.text.includes('Filed from the Yoke chat.'), 'The comment is outside the selected item');
    await closeDialog();
    if (kind === 'task') {
      const resize = drawer.getByRole('separator', { name: 'Resize the task panel' });
      await resize.waitFor();
      const original = await drawer.boundingBox();
      const edge = await resize.boundingBox();
      assert.ok(original && edge, 'Task overlay has a visible resize handle');
      const y = edge.y + edge.height / 2;
      await page.mouse.move(edge.x + edge.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(page.viewportSize().width - 1, y, { steps: 8 });
      await page.mouse.up();
      const minimum = Number(await resize.getAttribute('aria-valuemin'));
      const compact = await drawer.boundingBox();
      assert.ok(compact && compact.width < original.width && Math.abs(compact.width - minimum) <= 2,
        'Task overlay shrank to its minimum width');
      const header = drawer.locator('.drawer-head');
      const bounds = await header.boundingBox();
      const link = await share(header).boundingBox();
      assert.ok(bounds && link && link.x >= bounds.x - 1 && link.x + link.width <= bounds.x + bounds.width + 1,
        'The Secret link stays visible within the compact header');
      await header.getByRole('button', { name: 'Canvas', exact: true }).click();
      const canvas = page.locator('.canvas-panel .drawer-head');
      await canvas.waitFor();
      assert.equal(await share(canvas).count(), 0, 'The link belongs to task details');
      await canvas.getByRole('button', { name: 'Canvas', exact: true }).click();
      await canvas.waitFor({ state: 'hidden' });
    }
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
  }

  // The task case persists a compact width, so capture the wide epic first.
  await page.locator('button.epic[data-epic="yoke-7k2"]').click();
  await boardItem('epic', 'yoke-7k2', 'Voice composer');
  const task = 'Detect when speech starts and stops';
  await page.locator('.board-view .card', { hasText: task }).locator('button.t').click();
  await boardItem('task', 'yoke-7k2.4', task);
  assert.equal(await page.evaluate(() => window.secretItems.publications()), 0, 'Opening the dialog never publishes');
  assert.deepEqual(errors, []);
  console.log('Secret links: verified toolbar order with and without a publisher, the styled tip, exact message/task/epic targets, and zero publications.');
} finally {
  await browser.close();
}
