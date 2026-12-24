// Run with: python3 scripts/check-ui.py -- node dev/secretItemActions.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { closeReplies, openReplies } from './threadFixture.mjs';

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
  assert.equal(await share(own).count(), 1, 'The owner toolbar has a registered publisher');
  const copy = (row) => row.getByRole('button', { name: 'Copy message', exact: true });
  const replyTo = (row) => row.getByRole('button', { name: 'Reply in thread', exact: true });
  const more = (row) => row.locator('.msg-menu > summary');
  const lefts = async (buttons) => {
    const boxes = await Promise.all(buttons.map((button) => button.boundingBox()));
    assert.ok(boxes.every(Boolean), 'Every action is visible');
    return boxes;
  };
  const ascending = (boxes) => boxes.every((box, i) => i === 0 || box.x > boxes[i - 1].x);

  // Without a publisher, a sent message keeps its earlier toolbar: More, Reply, then Copy on the outer corner.
  await page.evaluate(async () => {
    const { registerSecretItemPublisher } = await import('/src/components/secretLinkButton.ts');
    registerSecretItemPublisher({ canShare: () => false, open() {} });
  });
  // The chat draws its rows again a moment after the publisher changes.
  await share(own).waitFor({ state: 'detached' });
  await own.hover();
  const plain = await lefts([more(own), replyTo(own), copy(own)]);
  assert.ok(ascending(plain), 'More, Reply, Copy without a Secret link');
  const bubble = await own.locator('.bubble').boundingBox();
  assert.ok(plain[2].x + plain[2].width > bubble.x + bubble.width, 'Copy sits on the outer corner');
  await page.screenshot({ path: join(output, 'sent-message-no-publisher.png'), clip: {
    x: Math.max(0, bubble.x - 120), y: Math.max(0, bubble.y - 24), width: Math.min(width - Math.max(0, bubble.x - 120), bubble.width + 150), height: bubble.height + 40,
  } });
  // In a thread the message box is right there, so its messages have no Reply.
  const incoming = (await openReplies(page, text)).locator(`.msg[data-msg="${turn}#1"]`);
  await incoming.hover();
  assert.ok(ascending(await lefts([copy(incoming), more(incoming)])), 'Copy, More on an incoming row');
  await closeReplies(page);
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
  await share(own).waitFor({ state: 'attached' });

  const dialog = page.getByRole('dialog', { name: 'Share a secret link', exact: true });
  const lastTarget = () => page.evaluate(() => window.secretItems.targets.at(-1));
  const closeDialog = async () => {
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  };

  async function messageActions(row, reply = true) {
    await row.hover();
    const buttons = [
      row.getByRole('button', { name: 'Copy message', exact: true }),
      ...(reply ? [row.getByRole('button', { name: 'Reply in thread', exact: true })] : []),
      share(row),
      row.locator('.msg-menu > summary'),
    ];
    const boxes = await Promise.all(buttons.map((button) => button.boundingBox()));
    assert.ok(boxes.every(Boolean), 'Every action is visible');
    const x = boxes.map((box) => box.x);
    assert.ok(x.every((value, i) => i === 0 || value > x[i - 1]), 'Copy, Reply, Secret link, More');
  }

  // The Secret link's hover tip is the same dark tip as Copy's, and its name is still read out.
  async function styledTip(row) {
    await row.hover();
    await copy(row).hover();
    const copyTip = await copy(row).evaluate((el) => { const s = getComputedStyle(el, '::after'); return [s.backgroundColor, s.color, s.font]; });
    await share(row).hover();
    const tip = await share(row).evaluate((el) => {
      const s = getComputedStyle(el, '::after');
      return { content: s.content, look: [s.backgroundColor, s.color, s.font], title: el.getAttribute('title'), name: el.getAttribute('aria-label') };
    });
    assert.deepEqual(tip, { content: '"Secret link"', look: copyTip, title: null, name: 'Secret link' }, 'The styled tip, not the browser tooltip');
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
  await styledTip(own);
  await messageScreenshot(own, 'sent-message-secret-link.png');
  const received = (await openReplies(page, text)).locator(`.msg[data-msg="${turn}#1"]`);
  await messageActions(received, false);
  await styledTip(received);
  await messageScreenshot(received, 'message-secret-link.png');
  await share(received).click();
  await dialog.waitFor();
  const item = await lastTarget();
  assert.deepEqual({ project: item.project, kind: item.kind, id: item.id, text: item.text },
    { project, kind: 'message', id: `${turn}#1`, text: reply });
  await closeDialog();
  await closeReplies(page);
  await own.hover();
  await share(own).click();
  await dialog.waitFor();
  assert.equal((await lastTarget()).id, turn, 'Sent message uses the turn key');
  assert.equal((await lastTarget()).text, text);
  await closeDialog();

  await page.locator('.view-toggle button[aria-label^="Build"]').click();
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
  await page.locator('.epic-card[data-epic="yoke-7k2"]').click();
  await boardItem('epic', 'yoke-7k2', 'Voice composer');
  const task = 'Detect when speech starts and stops';
  await page.locator('.board-view .card', { hasText: task }).locator('button.t').click();
  await boardItem('task', 'yoke-7k2.4', task);
  assert.equal(await page.evaluate(() => window.secretItems.publications()), 0, 'Opening the dialog never publishes');
  assert.deepEqual(errors, []);
  console.log('Secret links: verified toolbar order, exact message/task/epic targets, and zero publications.');
} finally {
  await browser.close();
}
