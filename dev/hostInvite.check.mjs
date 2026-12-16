// Headless check: a Yoke that hosts projects is opened with someone else's invite link.
//   python3 scripts/check-ui.py --base origin/main -- node dev/hostInvite.check.mjs OUT_DIR [chromium|webkit]
// Mock: ?invite=1&relay=up&silent=1&update=none opens the host's window with an invite to "Yoke";
// update=ready puts the update prompt up beside it. SHOT_TAG names the shots (after, or before on main).
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const tag = process.env.SHOT_TAG ?? 'after';
const engine = kind === 'webkit' ? webkit : chromium;
const browser = await engine.launch({ headless: true });
try {
  for (const update of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of [['invite', '1'], ['relay', 'up'], ['silent', '1'], ['update', update ? 'ready' : 'none']]) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    const name = `${kind}${update ? '-update' : ''}-${tag}`;
    await page.waitForTimeout(800);
    console.log(`${name}: at first, toast ${await page.locator('.toast').count()}`);
    await page.screenshot({ path: `${out}/${name}-1-opened.png` });
    // Past the old toast's 4 seconds.
    await page.waitForTimeout(4500);
    await page.screenshot({ path: `${out}/${name}-2-later.png` });
    const notice = page.getByRole('dialog', { name: 'Invite' });
    console.log(`${name}: notice ${await notice.count()}, toast ${await page.locator('.toast').count()}`);
    if (tag === 'after' && update) {
      const a = await notice.boundingBox();
      const b = await page.getByRole('dialog', { name: 'Update ready' }).boundingBox();
      assert.ok(a && b, 'both show');
      assert.ok(a.y >= b.y + b.height || b.y >= a.y + a.height || a.x >= b.x + b.width || b.x >= a.x + a.width, 'they do not overlap');
    } else if (tag === 'after') {
      assert.match(await notice.innerText(), /You're invited to the Yoke project\./);
      assert.match(await notice.innerText(), /This Mac's Yoke hosts your projects, so it can't join someone else's here\./);
      assert.match(await notice.innerText(), /Join from another Mac, or from another user account on this one\./);
      assert.equal(await notice.getByRole('button', { name: 'Open in browser' }).count(), 0);
      await notice.getByRole('button', { name: 'Close' }).click();
      await notice.waitFor({ state: 'detached' });
      await page.screenshot({ path: `${out}/${name}-3-closed.png` });
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`${kind}: ok`);
} finally {
  await browser.close();
}
