// Headless check: a message pill and a task pill beside it are one height and type size, in the chat
// and in a task's panel ("Mentioned in chat").
//   python3 scripts/check-ui.py --base origin/main -- node dev/pillSizes.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const first = page.locator('.msg .task-id-pill').first();
  await first.waitFor();
  const id = await first.getAttribute('data-bead-id');
  await page.evaluate(async (id) => {
    const { call, state } = await import('/src/app.ts');
    const event = { type: 'sent', id: '01PILLSIZES', at: Date.now(), to: state.selected, label: 'Concierge', text: `Asked in msg-01MA2CSVRDAWBZXA3Z73HBXX4N, filed as ${id}.` };
    await call('chat_record', { id: state.selected, event });
  }, id);
  // The thread redraws as it settles, so read both pills of one drawn message together, once they're laid out.
  const sizes = (root) => page.waitForFunction(([root, text]) => {
    const scope = [...document.querySelectorAll(root)].filter((e) => !text || e.textContent.includes(text)).pop();
    const read = (e) => e && { height: e.getBoundingClientRect().height, font: getComputedStyle(e).fontSize };
    const msg = read([...(scope?.querySelectorAll('.msg-pill') ?? [])].find((e) => e.getClientRects().length));
    const task = read(scope?.querySelector('.task-id-pill'));
    return msg?.height && task?.height ? { msg, task } : null;
  }, root).then((h) => h.jsonValue());
  const said = page.locator('.msg', { hasText: 'Asked in' }).last();
  const chat = await sizes(['.msg', 'Asked in']);
  console.log(tag, 'chat', JSON.stringify(chat));
  await said.screenshot({ path: `${out}/pill-sizes-chat-${tag}.png` });

  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator(`.board-view [data-bead-id="${id}"]`).first().click();
  await page.locator('.drawer .mentions-toggle').click();
  const mention = page.locator('.drawer .mentions-list > li').first();
  const panel = await sizes(['.drawer .mentions-list > li', '']);
  console.log(tag, 'panel', JSON.stringify(panel));
  await mention.screenshot({ path: `${out}/pill-sizes-panel-${tag}.png` });
  if (tag !== 'before') {
    for (const [where, m] of Object.entries({ chat, panel })) {
      assert.equal(m.msg.height, m.task.height, `${where}: message pill ${m.msg.height}px tall, task pill ${m.task.height}px`);
      assert.equal(m.msg.font, m.task.font, `${where}: message pill type ${m.msg.font}, task pill ${m.task.font}`);
    }
  }
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
