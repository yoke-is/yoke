// Headless check: an invited Owner or Collaborator cancels their own unanswered message, on a Mac
// that only joined (mode=guest) and on one that runs its own projects and joined Launch (joined).
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/memberCancel.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
// [name, query, project to open (joined Macs)]
const scenes = [
  ['collaborator', { mode: 'guest' }, null],
  ['owner', { mode: 'guest', access: 'owner' }, null],
  ['host-joined', { joined: '1', project: 'Launch' }, 'Launch'],
  // Still waiting for the host's Approve: no agent has it yet.
  ['held', { mode: 'guest', held: '1' }, null],
];
const browser = await chromium.launch({ headless: true });
try {
  for (const [name, query, open] of scenes) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of Object.entries({ update: 'none', silent: '1', ...query })) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    if (open) {
      await openProjectMenu(page);
      await page.getByRole('navigation', { name: 'Projects' }).locator('.proj', { has: page.locator('.name', { hasText: open }) }).click();
      await page.locator('.app-bar h1', { hasText: open }).waitFor();
    }
    const text = `Make the header blue ${name}`;
    const box = page.getByRole('textbox', { name: 'Message', exact: true });
    await box.fill(text);
    await box.press('Enter');
    const turn = page.locator('.thread .msg.me', { hasText: text });
    await turn.waitFor();
    const held = name === 'held';
    if (held) await turn.getByText("Waiting for the owner's approval").waitFor();
    const cancel = page.getByRole('button', { name: 'Cancel this message' }).last();
    const offered = await cancel.isVisible();
    console.log(`${tag} ${name}: cancel offered ${offered}`);
    // Cancel shows over the working dots on hover.
    if (offered && !held) await page.locator('.working .dots-cancel').last().hover();
    await page.screenshot({ path: `${out}/${tag}-${name}-sent.png` });
    if (tag === 'after') {
      assert.ok(offered, `${name}: Cancel is offered on their own message`);
      await cancel.click();
      // A held message was never sent, so nothing of it is left.
      await (held ? turn.waitFor({ state: 'detached' }) : page.locator('.working.note.cancelled').last().waitFor());
      assert.equal(await page.getByRole('button', { name: 'Cancel this message' }).count(), 0, `${name}: nothing left to cancel`);
      await page.screenshot({ path: `${out}/${tag}-${name}-cancelled.png` });
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`${tag}: ok`);
} finally {
  await browser.close();
}
