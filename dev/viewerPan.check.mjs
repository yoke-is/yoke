// python3 scripts/check-ui.py --base origin/main -- node dev/viewerPan.check.mjs
// A big picture, zoomed, follows the mouse and a two-finger scroll. In this Mac's own WebKit
// (dev/webkitHost.swift; macOS only), with real mouse and trackpad events: WebKit's work for each
// move over a picture is its own, so an event made in the page doesn't show it. What a move costs is
// the page's CPU time, which a busy Mac doesn't change.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { host } from './webkitHost.mjs';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
assert.equal(process.platform, 'darwin', 'This check needs macOS: it runs in the WebKit the Mac app uses.');
/** The most CPU time a move may take, in ms: a frame at 120 a second is 8. */
const MOST = 6;
const page = host('', 'silent&update=none')();
const until = async (js, what) => {
  for (let i = 0; i < 300; i++) {
    if (await page.js(js)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Never came: ${what}`);
};
const cpu = async () => {
  const time = execFileSync('ps', ['-o', 'cputime=', '-p', String(await page.pid())]).toString().trim();
  return time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) * 1000;
};
const place = async () => JSON.parse(await page.js(`(() => { const r = document.querySelector('.image-dialog > img').getBoundingClientRect(); return JSON.stringify([r.x, r.y]); })()`));

await until(`!!document.documentElement?.hasAttribute('data-mock-ready')`, 'the mock');
await page.js(`(async () => {
  const { openViewer } = await import('/src/components/attachmentViewer.ts');
  const c = Object.assign(document.createElement('canvas'), { width: 3456, height: 2234 });
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, 3456, 2234);
  g.fillStyle = '#15140f'; g.font = '22px system-ui';
  for (let y = 24; y < 2234; y += 28) g.fillText(('Line ' + y + ' of a screenshot full of words. ').repeat(9), 8, y);
  openViewer({ name: 'Plan.png', picture: c.toDataURL('image/png') }, null, { copy: async () => {}, download: async () => true, chat: () => {} });
  await document.querySelector('.image-dialog > img').decode();
  for (let i = 0; i < 4; i++) document.querySelector('[aria-label="Zoom in"]').click();
  window.moves = 0;
  addEventListener('pointermove', () => { window.moves++; }, true);
  window.shown = true;
})(); 0`);
await until('window.shown === true', 'the picture');

const from = await place();
const before = await cpu();
await page.drag(3000);
const spent = await cpu() - before;
const moves = await page.js('window.moves');
const to = await place();
const each = spent / moves;
console.log(`${moves} moves in 3 s, ${each.toFixed(1)} ms of CPU each`);
assert.ok(Math.hypot(to[0] - from[0], to[1] - from[1]) > 20, `the drag moved the picture: ${from} to ${to}`);
assert.ok(each < MOST, `a move costs ${each.toFixed(1)} ms of CPU, over ${MOST}`);
assert.equal(await page.js(`document.querySelectorAll('.image-dialog.panning').length`), 0, 'the drag is over');

/** A two-finger scroll moves the picture by as much as the fingers, one way at a time. */
for (const [across, axis, name] of [[false, 1, 'down'], [true, 0, 'across']]) {
  const at = await place();
  assert.equal(await page.glide(Array(20).fill(-6), across), -120);
  await until(`Math.abs(document.querySelector('.image-dialog > img').getBoundingClientRect().${axis ? 'y' : 'x'} - ${at[axis] - 120}) <= 2`, `a scroll ${name} of 120 px, from ${at}`);
  assert.ok(Math.abs((await place())[1 - axis] - at[1 - axis]) <= 1, `a scroll ${name} goes only that way`);
}
console.log('A two-finger scroll moves it both ways');
page.close();
process.exit(0);
