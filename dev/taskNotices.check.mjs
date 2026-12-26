// Headless check: on the host's window, task changes put no line on the Board and no toast on any
// page, neither when they happen nor once Yoke comes back from the background. The Inbox keeps them:
// dev/inboxTaskNews.check.mjs covers that.
//   python3 scripts/check-ui.py --base origin/main -- node dev/taskNotices.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&silent=1`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const shown = () => page.evaluate(() => [...document.querySelectorAll('.toast, .notice')].map((e) => e.textContent));
  const tell = (away, ids) => page.evaluate(async ({ away, ids }) => {
    const { state } = await import('/src/app.ts');
    const { tellArci } = await import('/src/arciTell.ts');
    const bead = (id, title, over = {}) => ({ id, title, description: '', status: 'open', issue_type: 'task', priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: 'u1', closed_at: null, ...over });
    const focus = document.hasFocus;
    if (away) document.hasFocus = () => false;
    await tellArci(state.selected, ids.map(([id, title]) => bead(id, title)), ids.map(([id, title]) => bead(id, title, { status: 'closed', closed_at: 'c1' })));
    document.hasFocus = focus;
    window.dispatchEvent(new Event('focus'));
    await new Promise((r) => setTimeout(r, 100));
  }, { away, ids });
  // While the person looks at the Board.
  await tell(false, [['yoke-a1', 'Add agents opens on two boxes']]);
  const onBoard = await shown();
  await page.screenshot({ path: `${out}/${tag}-task-notices-board.png` });
  // While Yoke is behind another app, then back in front.
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  await tell(true, [['yoke-b1', 'Worker setup: list Tailscale peers'], ['yoke-c1', 'Sign the Mac build']]);
  const onReturn = await shown();
  await page.screenshot({ path: `${out}/${tag}-task-notices-return.png` });
  console.log(`${tag}: board ${JSON.stringify(onBoard)}; after return ${JSON.stringify(onReturn)}`);
  if (tag === 'after') {
    assert.deepEqual(onBoard, []);
    assert.deepEqual(onReturn, []);
    assert.deepEqual(errors, []);
  }
  console.log('ok');
} finally {
  await browser.close();
}
