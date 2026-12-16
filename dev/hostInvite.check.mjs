// Headless check: a Yoke that hosts projects is opened with someone else's invite link.
//   python3 scripts/check-ui.py --base origin/main -- node dev/hostInvite.check.mjs OUT_DIR [chromium|webkit]
// Mock: ?invite=1&relay=up&silent=1&update=none opens the host's window with an invite to "Yoke";
// update=ready puts the update prompt up beside it; updated=1 opens What's new and, once it is closed,
// the autonomy review card; invite-name= names another project; the -setup scene puts host setup's
// checklist up over it. SHOT_TAG names the shots (after, or before on main).
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const tag = process.env.SHOT_TAG ?? 'after';
const engine = kind === 'webkit' ? webkit : chromium;
const wide = 'W'.repeat(40);
const scenes = [
  { name: '', flags: { update: 'none' } },
  { name: '-update', flags: { update: 'ready' } },
  { name: '-updated', flags: { update: 'none', updated: '1' }, viewport: { width: 760, height: 520 } },
  { name: '-setup', flags: { update: 'none' } },
  { name: '-wide', flags: { update: 'none', 'invite-name': wide }, viewport: { width: 760, height: 520 } },
];
const apart = (a, b) => a.y >= b.y + b.height || b.y >= a.y + a.height || a.x >= b.x + b.width || b.x >= a.x + a.width;
/** The element a click at the middle of `box` lands on is inside `locator`. */
const hits = (locator, box) => locator.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [box.x + box.width / 2, box.y + box.height / 2]);

const browser = await engine.launch({ headless: true });
try {
  for (const scene of scenes) {
    const page = await browser.newPage({ viewport: scene.viewport ?? { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of Object.entries({ invite: '1', relay: 'up', silent: '1', ...scene.flags })) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    const name = `${kind}${scene.name}-${tag}`;
    const notice = page.getByRole('dialog', { name: 'Invite' });
    console.log(`${name}: ${url.search}`);
    if (scene.name === '-updated') {
      const whatsNew = page.getByRole('dialog', { name: /^What's new in Yoke/ });
      await whatsNew.waitFor();
      await page.screenshot({ path: `${out}/${name}-1-whats-new.png` });
      await page.keyboard.press('Escape');
      await whatsNew.waitFor({ state: 'detached' });
      const card = page.getByRole('region', { name: 'Review your autonomy level' });
      await card.waitFor();
      await page.screenshot({ path: `${out}/${name}-2-after-whats-new.png` });
      // main has no invite notice yet (it showed a toast).
      const a = (await notice.count()) ? await notice.boundingBox() : null;
      const b = await card.boundingBox();
      console.log(`${name}: invite ${JSON.stringify(a)}, autonomy card ${JSON.stringify(b)}`);
      if (tag === 'after') {
        assert.ok(a && b && apart(a, b), 'the invite notice and the autonomy card do not overlap');
        const close = notice.getByRole('button', { name: 'Close' });
        assert.ok(await hits(notice, a), 'the notice is on top');
        assert.ok(await hits(close, await close.boundingBox()), 'its Close button is on top');
        await close.click();
        await notice.waitFor({ state: 'detached' });
        await card.waitFor();
        await page.screenshot({ path: `${out}/${name}-3-closed.png` });
      }
    } else if (scene.name === '-setup') {
      // Host setup's checklist replaces the window; an invite opened then still gets its notice.
      await page.evaluate(async () => { const app = await import('/src/app.ts'); app.state.setup = true; app.render(); });
      await page.locator('main.welcome').waitFor();
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${out}/${name}-1-setup.png` });
      console.log(`${name}: notice on the setup screen ${await notice.count()}`);
      if (tag === 'after') {
        await notice.getByRole('button', { name: 'Close' }).click();
        await notice.waitFor({ state: 'detached' });
      }
    } else if (scene.name === '-wide') {
      if (tag === 'after') await notice.waitFor();
      else await page.waitForTimeout(800);
      await page.screenshot({ path: `${out}/${name}-1-opened.png` });
      const over = (await notice.count()) ? await notice.evaluate((el) => el.scrollWidth - el.clientWidth) : null;
      const page_ = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      console.log(`${name}: notice overflows by ${over}px, page by ${page_}px`);
      if (tag === 'after') {
        assert.equal(over, 0, 'a long project name wraps inside the notice');
        assert.match(await notice.innerText(), new RegExp(`the ${wide.slice(0, 10)}`));
      }
    } else {
      await page.waitForTimeout(800);
      console.log(`${name}: at first, toast ${await page.locator('.toast').count()}`);
      await page.screenshot({ path: `${out}/${name}-1-opened.png` });
      // Past the old toast's 4 seconds.
      await page.waitForTimeout(4500);
      await page.screenshot({ path: `${out}/${name}-2-later.png` });
      console.log(`${name}: notice ${await notice.count()}, toast ${await page.locator('.toast').count()}`);
      if (tag === 'after' && scene.name === '-update') {
        const a = await notice.boundingBox();
        const b = await page.getByRole('dialog', { name: 'Update ready' }).boundingBox();
        assert.ok(a && b, 'both show');
        assert.ok(apart(a, b), 'they do not overlap');
      } else if (tag === 'after') {
        assert.match(await notice.innerText(), /You're invited to the Yoke project\./);
        assert.match(await notice.innerText(), /This Mac's Yoke hosts your projects, so it can't join someone else's here\./);
        assert.match(await notice.innerText(), /Join from another Mac, or from another macOS account on this one\./);
        assert.equal(await notice.getByRole('button', { name: 'Open in browser' }).count(), 0);
        await notice.getByRole('button', { name: 'Close' }).click();
        await notice.waitFor({ state: 'detached' });
        await page.screenshot({ path: `${out}/${name}-3-closed.png` });
      }
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`${kind}: ok`);
} finally {
  await browser.close();
}
