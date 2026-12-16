// Headless check: a guest the room no longer lets in gets a greyed composer that says why.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/guestRemovedComposer.check.mjs OUT_DIR
// Mock: ?mode=guest&update=none, plus cutoff=1 (left the host's organization, so also removed) or access=viewer.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const scenes = [
  ['cutoff', { cutoff: '1' }, 'This project no longer lets your Yoke account in'],
  ['viewer', { access: 'viewer' }, 'You can view only'],
  ['collaborator', {}, null],
];
const browser = await chromium.launch({ headless: true });
try {
  for (const [name, extra, why] of scenes) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of Object.entries({ mode: 'guest', update: 'none', ...extra })) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    const box = page.locator('.composer-wrap textarea').first();
    await box.waitFor();
    const state = { disabled: await box.isDisabled(), placeholder: await box.getAttribute('placeholder') };
    console.log(`${tag} ${name}: ${JSON.stringify(state)} ${page.url().replace(/^.*\?/, '?')}`);
    await page.screenshot({ path: `${out}/${tag}-${name}.png` });
    if (tag === 'after') {
      assert.equal(state.disabled, why !== null, `${name}: composer disabled`);
      if (why) assert.equal(state.placeholder, why, `${name}: says why`);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`${tag}: ok`);
} finally {
  await browser.close();
}
