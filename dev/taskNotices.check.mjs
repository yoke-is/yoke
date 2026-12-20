// Headless check: task changes told while Yoke was in the background come back as a short list, a
// line per task, with no improvement notes (label retro) and no "You're Accountable for it." on
// every change.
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
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const said = await page.evaluate(async () => {
    const { state } = await import('/src/app.ts');
    const { tellArci } = await import('/src/arciTell.ts');
    const bead = (id, title, over = {}) => ({ id, title, description: '', status: 'open', issue_type: 'task', priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: 'u1', closed_at: null, ...over });
    const retro = { labels: ['retro'] };
    const done = { status: 'closed', closed_at: 'c1' };
    // Yoke is behind another app: each read's news waits for it to come back.
    const focus = document.hasFocus;
    document.hasFocus = () => false;
    const id = state.selected;
    await tellArci(id, [bead('yoke-r1', 'Retro: pr-wait.sh printed the drop to a file nobody read', retro), bead('yoke-a1', 'Add agents opens on two boxes')],
      [bead('yoke-r1', 'Retro: pr-wait.sh printed the drop to a file nobody read', { ...retro, ...done }), bead('yoke-a1', 'Add agents opens on two boxes', done)]);
    await tellArci(id, [bead('yoke-r2', 'Retro: zsh doesn\'t split set -- $x', retro), bead('yoke-r3', 'Retro: roborev close takes a bare job id', retro), bead('yoke-b1', 'Worker setup: list Tailscale peers'), bead('yoke-c1', 'Sign the Mac build')],
      [bead('yoke-r2', 'Retro: zsh doesn\'t split set -- $x', { ...retro, ...done }), bead('yoke-r3', 'Retro: roborev close takes a bare job id', { ...retro, ...done }), bead('yoke-b1', 'Worker setup: list Tailscale peers', done), bead('yoke-c1', 'Sign the Mac build', { status: 'blocked', updated_at: 'u2' })]);
    document.hasFocus = focus;
    window.dispatchEvent(new Event('focus'));
    await new Promise((r) => setTimeout(r, 100));
    return document.querySelector('.toast')?.textContent ?? null;
  });
  console.log(`${tag}:\n${said}`);
  await page.screenshot({ path: `${out}/${tag}-task-notices.png` });
  if (tag === 'after') {
    const project = await page.evaluate(async () => { const { state } = await import('/src/app.ts'); return state.projects.find((p) => p.id === state.selected).name; });
    assert.equal(said, `Done: task-a1 Add agents opens on two boxes · ${project}\n2 tasks changed · ${project}:\nBlocked: task-c1 Sign the Mac build\nDone: task-b1 Worker setup: list Tailscale peers`);
    // Task news keeps its line breaks; any other notice is shown as before.
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.toast, .notice')].map((e) => getComputedStyle(e).whiteSpace)), ['pre-line', 'pre-line']);
    await page.evaluate(async () => (await import('/src/app.ts')).showNotice('One\ntwo'));
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.notice')).whiteSpace), 'normal');
    assert.deepEqual(errors, []);
  }
  console.log('ok');
} finally {
  await browser.close();
}
