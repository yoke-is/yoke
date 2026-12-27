// Headless check: someone who waits to be let in shows above every view of the host's within 3
// seconds, with Let in and Not now, and at the top of People until answered; and the person waiting
// reads who was asked and whether they are online, and gets in without a reload.
//   python3 scripts/check-ui.py --timeout 240 -- node dev/waitingToJoin.check.mjs OUT_DIR
// Mock: window.__guestCame has someone open an invite; ?mode=guest&askedin=away is a guest not let in yet.
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.', tag = process.env.SHOT_TAG ?? 'after';
const SOON = 3000;
for (const [name, engine] of Object.entries({ chromium, webkit })) {
  const browser = await engine.launch({ headless: true });
  const errors = [];
  const open = async (query, viewport) => {
    const page = await (await browser.newContext({ viewport })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&calm&update=none&signedin=1&${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    return page;
  };
  const shot = (page, what) => page.screenshot({ path: `${out}/${tag}-${name}-${what}.png` });
  const fits = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing is wider than the window');
  try {
    const page = await open('relay=up', { width: 1280, height: 860 });
    const bar = page.getByRole('region', { name: 'Waiting to be let in' }).and(page.locator('.waiting-bar'));
    const show = (what) => page.evaluate(async (w) => {
      const app = await import('/src/app.ts');
      if (['chat', 'board', 'library'].includes(w)) { app.setMode({ kind: 'view' }); app.setView(w); } else app.setMode({ kind: w });
    }, what);
    const come = (id, who, project) => page.evaluate((a) => window.__guestCame(...a), project ? [id, who, project] : [id, who]);
    let n = 0;
    for (const view of ['chat', 'board', 'library', 'people', 'inbox', 'settings']) {
      await show(view);
      const id = `m-${view}`, who = `Zoe ${'Lind Park Vale Moss Reed Hart'.split(' ')[n++]}`;
      // In a project other than the one on screen, too.
      await come(id, who, view === 'board' ? '01SEEDREMOTEREPO' : undefined);
      await bar.getByText(`${who} is waiting to join`).waitFor({ timeout: SOON });
      await bar.getByRole('button', { name: `Not now: ${who}` }).waitFor();
      await fits(page); await shot(page, `owner-${view}`);
      await bar.getByRole('button', { name: `Let ${who} in` }).click();
      await bar.waitFor({ state: 'detached', timeout: SOON });
    }
    await show('people');
    await come('mw', 'Wren Ito');
    await bar.getByText('Wren Ito is waiting').waitFor({ timeout: SOON });
    const top = page.locator('.directory > section').first();
    assert.equal(await top.getAttribute('aria-label'), 'Waiting to be let in');
    assert.match(await bar.ariaSnapshot(), /button "Let Wren Ito in"[\s\S]*button "Not now: Wren Ito"/);
    await bar.getByRole('button', { name: 'Not now: Wren Ito' }).press('Enter');
    await bar.waitFor({ state: 'detached', timeout: SOON });
    await page.getByText('Wren Ito is still waiting, at the top of People').waitFor();
    assert.match(await top.innerText(), /Wren Ito Collaborator/);
    await shot(page, 'owner-not-now');
    await top.getByRole('button', { name: 'Let Wren Ito in' }).click();
    await page.getByRole('region', { name: 'Wren Ito', exact: true }).waitFor({ timeout: SOON });
    assert.equal(await page.locator('.dir-waiting').count(), 0);
    await shot(page, 'owner-let-in');

    // Someone removed before says so in all four places, and someone new doesn't.
    await page.evaluate(() => window.__guestCame('mr', 'Rae Moss', undefined, true));
    await come('mn', 'Ned Hart');
    const note = 'They were removed before';
    const marked = async (rows, what, words = note) => {
      await rows.filter({ hasText: 'Rae Moss' }).filter({ hasText: words }).first().waitFor({ timeout: SOON });
      assert.equal(await rows.filter({ hasText: 'Ned Hart' }).filter({ hasText: words }).count(), 0, `${what}: nothing extra for someone new`);
      await shot(page, `removed-before-${what}`);
    };
    await marked(bar.locator('.limit-moved'), 'bar');
    await marked(top.locator('li'), 'people');
    await show('chat');
    await marked(page.locator('main .agent-prompt'), 'chat');
    await page.evaluate(async () => (await import('/src/components/dialogs.ts')).openDialog('invite', '01SEEDLOCAL'));
    await marked(page.locator('.share-person'), 'share', 'Removed before');
    await fits(page);
    await page.keyboard.press('Escape');
    for (const who of ['Rae Moss', 'Ned Hart']) await bar.getByRole('button', { name: `Let ${who} in` }).click();
    await bar.waitFor({ state: 'detached', timeout: SOON });
    await show('people');

    // Keyboard focus in People stays there when a redraw makes the buttons again.
    await come('mf', 'Ida Fox');
    await top.getByRole('button', { name: 'Let Ida Fox in' }).focus();
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    await page.waitForTimeout(100);
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.dir-waiting')), 'focus stays in People');

    // The narrowest window, with a name long enough to wrap and more people than fit: the bar scrolls
    // to each of them, a redraw midway doesn't stop it, and the window keeps its place.
    const small = await open('relay=up', { width: 480, height: 700 });
    const many = ['Maximiliana Featherstonehaugh-Cholmondeley', 'Bo', 'Ada', 'Eli', 'Cy', 'Dot', 'Zed'];
    for (const [i, who] of many.entries()) await small.evaluate((a) => window.__guestCame(...a), [`s${i}`, who]);
    const list = small.locator('.waiting-bar');
    await list.getByText('Zed is waiting to join').waitFor({ timeout: SOON });
    const seen = await list.evaluate(async (el) => {
      const { render } = await import('/src/app.ts');
      const edges = [...el.querySelectorAll('button')].map((b) => b.getBoundingClientRect()).map((b) => [b.left, b.right]);
      const full = el.scrollHeight - el.clientHeight, height = el.offsetHeight;
      el.scrollBy({ top: full, behavior: 'smooth' });
      const tops = [];
      for (let n = 0; n < 150; n++) {
        await new Promise(requestAnimationFrame);
        const now = document.querySelector('.waiting-bar');
        tops.push(now.scrollTop);
        if (tops.length % 5 === 0) render();
        if (now.scrollTop >= full - 1) break;
      }
      return { edges, full, height, tops };
    });
    assert.equal(seen.edges.length, 2 * many.length);
    for (const [left, right] of seen.edges) assert.ok(left >= 0 && right <= 480, `every button is inside the window: ${left} to ${right}`);
    assert.ok(seen.full > 0 && seen.height <= 281, `the bar scrolls and takes at most two fifths of the window: ${seen.height}`);
    assert.ok(seen.tops.at(-1) >= seen.full - 1, `the scroll runs its length: ${seen.tops.at(-1)} of ${seen.full}`);
    assert.ok(seen.tops.every((t, n) => n === 0 || t >= seen.tops[n - 1] - 1), 'and never jumps back');
    await fits(small); await shot(small, 'owner-narrow');
    const beside = await list.evaluate((el) => {
      const other = Object.assign(document.createElement('div'), { style: 'flex: none; height: 600px' }), was = el.offsetHeight;
      el.before(other);
      const now = el.offsetHeight;
      other.remove();
      return [was, now];
    });
    assert.equal(beside[1], beside[0], 'another tall bar above it leaves its height alone');
    await list.getByRole('button', { name: 'Not now: Zed' }).click();
    await list.getByText('Zed is waiting').waitFor({ state: 'detached', timeout: SOON });
    // One fewer at the end leaves it as far down as it still goes, not back at the top.
    assert.ok(await list.evaluate((el) => el.scrollTop) > 0, 'an answer keeps the place in the list');

    const guest = await open('mode=guest&askedin=away', { width: 1280, height: 800 });
    const main = guest.locator('main').first();
    await main.getByText("DROdio has been asked to let you in but isn't online in this project now. They'll see it when they open it in Yoke.").waitFor();
    await shot(guest, 'guest-away');
    await guest.evaluate(() => { window.__notReloaded = true; window.__hostHere(true); });
    await main.getByText('DROdio has been asked to let you in and is online now.').waitFor({ timeout: SOON });
    await shot(guest, 'guest-here');
    await guest.evaluate(() => window.__letIn());
    await main.getByText('Waiting to be let in').waitFor({ state: 'detached', timeout: SOON });
    await guest.locator('.vc-box [contenteditable]').first().waitFor();
    assert.equal(await guest.evaluate(() => window.__notReloaded), true, 'in without a reload');
    await shot(guest, 'guest-in');
    assert.deepEqual(errors, []);
    console.log(`${name}: shown above every view, answered from the bar and People, and the wait explained`);
  } finally { await browser.close(); }
}
