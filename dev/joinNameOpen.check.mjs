// Headless check: someone whose account has no name, in a project they joined, is asked for one each
// time they open it (the one open at launch too), can say Not now, and isn't asked once they save one.
// A host is never asked about the project they share from their Mac, where members see the Mac's
// name, and Share's People tells them how a member with no name came in.
//   python3 scripts/check-ui.py -- node dev/joinNameOpen.check.mjs OUT_DIR
// Mock: ?members=3&nameless&signedin=1&noname&relay=up is a host sharing a project with a member who
// has no name; ?mode=guest&signedin=1&noname&relay=up is a guest with no name in the host's project.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });

async function mock(flags, before) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  if (before) await page.addInitScript(before);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [...flags, ['signedin', '1'], ['noname', ''], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  return { page, errors, dialog: page.locator('dialog.join-name') };
}

try {
  // The host: their shared project's room is read at launch, and nothing asks.
  {
    const { page, errors, dialog } = await mock([['members', '3'], ['nameless', '']]);
    const { shared, other, atLaunch } = await page.evaluate(async () => {
      const { state } = await import('/src/app.ts');
      return { shared: '01SEEDLOCAL', other: state.projects.find((p) => p.id !== '01SEEDLOCAL').id, atLaunch: state.selected };
    });
    assert.equal(atLaunch, shared, 'Yoke opens on the shared project');
    await page.locator('.member-avatar').first().waitFor();
    await page.waitForTimeout(800);
    assert.equal(await dialog.count(), 0, 'the host is not asked at launch');
    const open = (id) => page.evaluate(async (id) => (await import('/src/app.ts')).select(id), id);
    await open(other);
    await open(shared);
    await page.waitForTimeout(500);
    assert.equal(await dialog.count(), 0, 'nor when they open it again');
    await page.locator('.side button.people-invite').click();
    const share = page.getByRole('dialog', { name: /^Share the .+ project$/ });
    const row = share.locator('.share-person', { hasText: 'Someone with no name' });
    await row.waitFor();
    assert.match(await row.locator('.share-person-came').textContent(), /^Joined by email invite on \w{3} \d{1,2}$/);
    assert.equal(await share.locator('.share-person-came').count(), 1, 'only beside the person with no name');
    await row.screenshot({ path: `${out}/${tag}-people-row.png` });
    await share.screenshot({ path: `${out}/${tag}-share.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  // The guest: their only project is open at launch and asks once its room and their account are read.
  {
    const { page, errors, dialog } = await mock([['mode', 'guest']]);
    const reopen = () => page.evaluate(async () => {
      const { state } = await import('/src/app.ts');
      void (await import('/src/guest.ts')).projectOpened(state.selected);
    });
    await dialog.waitFor();
    assert.equal(await dialog.locator('h2').textContent(), 'Add your name');
    await dialog.screenshot({ path: `${out}/${tag}-asked.png` });
    await dialog.getByRole('button', { name: 'Not now' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.waitForTimeout(800);
    assert.equal(await dialog.count(), 0, 'asked once for this open');
    await reopen();
    await dialog.waitFor();
    await dialog.locator('input[name=name]').fill('Dana Reyes');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.waitFor({ state: 'detached' });
    await reopen();
    await page.waitForTimeout(300);
    assert.equal(await dialog.count(), 0, 'not asked again once there is a name');
    assert.deepEqual(errors, []);
    await page.close();
  }
  // The first launch after an update brings What's new too: one shows at a time, whichever came first.
  for (const how of ['X', 'Escape', 'outside']) {
    const { page, errors, dialog } = await mock([['mode', 'guest'], ['updated', '1']], () => {
      window.both = 0;
      const look = () => {
        if (document.querySelector('dialog.join-name') && document.querySelector('.whats-new')) window.both++;
        requestAnimationFrame(look);
      };
      look();
    });
    const notes = page.locator('.whats-new');
    const first = await Promise.race([dialog.waitFor().then(() => 'ask'), notes.waitFor().then(() => 'notes')]);
    await page.waitForTimeout(1000);
    if (first === 'ask') {
      assert.equal(await notes.count(), 0, "What's new waits for the ask");
      if (how === 'X') await page.screenshot({ path: `${out}/${tag}-asked-first.png` });
      await dialog.getByRole('button', { name: 'Not now' }).click();
      await notes.waitFor();
    }
    // Opening the project again while What's new shows: the ask waits for it to close.
    await page.evaluate(async () => {
      const { state } = await import('/src/app.ts');
      void (await import('/src/guest.ts')).projectOpened(state.selected);
    });
    await page.waitForTimeout(300);
    assert.equal(await dialog.count(), 0, "the ask waits for What's new");
    if (how === 'X') await notes.getByRole('button', { name: 'Close', exact: true }).first().click();
    else if (how === 'Escape') await page.keyboard.press('Escape');
    else await page.mouse.click(5, 855);
    await dialog.waitFor();
    assert.equal(await notes.count(), 0, how);
    assert.equal(await page.evaluate(() => window.both), 0, 'never both at once');
    assert.deepEqual(errors, []);
    await page.close();
  }
  // A live page open in the chat isn't modal, so it doesn't hold the ask back; expanded, it does.
  {
    const { page, errors, dialog } = await mock([['mode', 'guest']]);
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Not now' }).click();
    const reopen = () => page.evaluate(async () => {
      const { state } = await import('/src/app.ts');
      void (await import('/src/guest.ts')).projectOpened(state.selected);
    });
    await page.evaluate(() => {
      const live = document.createElement('dialog');
      live.id = 'live';
      document.body.append(live);
      live.showModal();
    });
    await reopen();
    await page.waitForTimeout(300);
    assert.equal(await dialog.count(), 0, 'not over a modal dialog');
    await page.evaluate(() => { const live = document.getElementById('live'); live.close(); live.show(); live.setAttribute('aria-modal', 'false'); });
    await reopen();
    await dialog.waitFor();
    assert.deepEqual(errors, []);
  }
  console.log('host never asked; guest asked at launch, Not now, asked again on open, saved; creator sees how they came in; the ask waits for What\'s new and not for a live page');
} finally {
  await browser.close();
}
