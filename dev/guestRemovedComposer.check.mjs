// Headless check: a project that no longer lets this Mac in gets a greyed composer that says why,
// on a Mac that only joined (mode=guest) and on one that hosts projects of its own (joined).
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/guestRemovedComposer.check.mjs OUT_DIR
// Mock: removed, deleted, cutoff (left the organization, so also removed) or access=viewer.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const REMOVED = 'An Owner removed you from this project';
// [name, query, project to open (joined Macs), why it's greyed or null when it can be written in]
const scenes = [
  ['removed', { mode: 'guest', removed: '1' }, null, REMOVED],
  ['deleted', { mode: 'guest', deleted: '1' }, null, 'The project owner stopped sharing this project'],
  ['cutoff', { mode: 'guest', cutoff: '1' }, null, 'This project no longer lets your Yoke account in'],
  ['viewer', { mode: 'guest', access: 'viewer' }, null, 'You can view only'],
  ['collaborator', { mode: 'guest' }, null, null],
  ['host-joined-removed', { joined: '1', removed: '1', project: 'Launch' }, 'Launch', REMOVED],
  // Main's mock has no removed or deleted flag: cutoff is the before picture of an ended project.
  ['host-joined-cutoff', { joined: '1', cutoff: '1', project: 'Launch' }, 'Launch', 'This project no longer lets your Yoke account in'],
  ['host-own-project', { joined: '1', removed: '1', project: 'Launch' }, 0, null],
];
const browser = await chromium.launch({ headless: true });
try {
  for (const [name, query, open, why] of scenes) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of Object.entries({ update: 'none', silent: '1', ...query })) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    if (open !== null) {
      const side = page.getByRole('navigation', { name: 'Projects' }).locator('.proj');
      const row = typeof open === 'number' ? side.nth(open) : side.filter({ has: page.locator('.name', { hasText: open }) });
      const title = (await row.locator('.name').textContent()).trim();
      await row.click();
      await page.locator('.app-bar h1', { hasText: title }).waitFor();
    }
    const wrap = page.locator('.composer-wrap').first();
    const box = wrap.locator('textarea').first();
    await box.waitFor();
    // A project switch disables the box for a moment; the greyed composer is its own element.
    const state = { greyed: await wrap.evaluate((el) => el.classList.contains('view-only')), placeholder: await box.getAttribute('placeholder') };
    console.log(`${tag} ${name}: ${JSON.stringify(state)} ${page.url().replace(/^.*\?/, '?')}`);
    await page.screenshot({ path: `${out}/${tag}-${name}.png` });
    if (tag === 'after') {
      assert.equal(state.greyed, why !== null, `${name}: composer greyed`);
      if (why) {
        assert.equal(state.placeholder, why, `${name}: says why`);
        assert.ok(await box.isDisabled(), `${name}: nothing to type into`);
      }
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`${tag}: ok`);
} finally {
  await browser.close();
}
