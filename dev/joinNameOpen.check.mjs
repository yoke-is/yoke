// Headless check: someone whose account has no name, in a project they joined, is asked for one each
// time they open it (the one open at launch too), can say Not now, and isn't asked once they save one.
// A host is never asked about the project they share from their Mac, where members see the Mac's
// name, and Share's People tells them how a member with no name came in.
//   python3 scripts/check-ui.py -- node dev/joinNameOpen.check.mjs OUT_DIR [chromium|webkit]
// Mock: ?members=3&nameless&signedin=1&noname&relay=up is a host sharing a project with a member who
// has no name; ?mode=guest&signedin=1&noname&relay=up is a guest with no name in the host's project.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import * as engines from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await engines[process.argv[3] ?? 'chromium'].launch({ headless: true });

/** Leave the open project and open it again, each drawn, as opening another in between does. */
const reopen = (page) => page.evaluate(async () => {
  const { render, select, state } = await import('/src/app.ts');
  const here = state.selected;
  state.selected = null;
  render();
  select(here);
});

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
    await dialog.waitFor();
    assert.equal(await dialog.locator('h2').textContent(), 'Add your name');
    await dialog.screenshot({ path: `${out}/${tag}-asked.png` });
    await dialog.getByRole('button', { name: 'Not now' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.waitForTimeout(800);
    assert.equal(await dialog.count(), 0, 'asked once for this open');
    await reopen(page);
    await dialog.waitFor();
    await dialog.locator('input[name=name]').fill('Dana Reyes');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.waitFor({ state: 'detached' });
    await reopen(page);
    await page.waitForTimeout(300);
    assert.equal(await dialog.count(), 0, 'not asked again once there is a name');
    assert.deepEqual(errors, []);
    await page.close();
  }
  // The first launch after an update brings What's new too: one shows at a time, whichever came first.
  for (const how of ['X', 'Escape', 'outside', 'a selection dragged out']) {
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
    await reopen(page);
    await page.waitForTimeout(300);
    assert.equal(await dialog.count(), 0, "the ask waits for What's new");
    if (how === 'X') await notes.getByRole('button', { name: 'Close', exact: true }).first().click();
    else if (how === 'Escape') await page.keyboard.press('Escape');
    else if (how === 'outside') await page.mouse.click(5, 855);
    else {
      // The press on the words holds the redraw that takes the window away until it ends.
      const words = await notes.locator('h2').boundingBox();
      await page.mouse.move(words.x + 20, words.y + words.height / 2);
      await page.mouse.down();
      await page.mouse.move(5, 855, { steps: 8 });
      await page.mouse.up();
    }
    await dialog.waitFor();
    assert.equal(await notes.count(), 0, how);
    assert.equal(await page.evaluate(() => window.both), 0, 'never both at once');
    assert.deepEqual(errors, []);
    await page.close();
  }
  // A Mac with projects of its own that joined one: asked when that one is opened, by its row.
  {
    const { page, errors, dialog } = await mock([['joined', '']]);
    await page.waitForTimeout(800);
    assert.equal(await dialog.count(), 0, 'not in a project of their own');
    const go = (joined) => page.evaluate(async (joined) => {
      const { select, state } = await import('/src/app.ts');
      select(state.projects.find((p) => state.joined.some((v) => v.room === p.id) === joined).id);
    }, joined);
    for (const time of ['first', 'second']) {
      await go(true);
      await dialog.waitFor();
      await dialog.getByRole('button', { name: 'Not now' }).click();
      await dialog.waitFor({ state: 'detached' });
      await go(false);
      await page.waitForTimeout(300);
      assert.equal(await dialog.count(), 0, `${time}: not in their own`);
    }
    // A task opens over the Inbox, and its link to the chat leaves for that task's project, here one of
    // their own. Back to Inbox then selects the joined one without showing it.
    await go(true);
    await dialog.getByRole('button', { name: 'Not now' }).click();
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    await page.locator("main.inbox section[aria-label='Tasks that need you'] .inbox-item").first().click();
    await page.locator('.task-panel .drawer button.refer').click();
    await page.locator('main.chat').waitFor();
    await page.getByRole('button', { name: 'Back to Inbox' }).click();
    await page.locator('main.inbox').waitFor();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}/${tag}-back-to-inbox.png` });
    assert.equal(await page.evaluate(async () => {
      const { state } = await import('/src/app.ts');
      return state.joined.some((v) => v.room === state.selected);
    }), true, 'Back to Inbox selects the joined project again');
    assert.equal(await dialog.count(), 0, 'not over the Inbox');
    await go(true);
    await dialog.waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
  // Offline at launch, the account is read late; the command palette, open meanwhile, holds the ask.
  {
    const { page, errors, dialog } = await mock([['mode', 'guest'], ['signincheck', 'late']]);
    await page.waitForTimeout(800);
    assert.equal(await dialog.count(), 0, 'nobody is known to be signed in');
    await page.keyboard.press('Meta+k');
    const palette = page.locator('.command-palette');
    await palette.waitFor();
    await page.evaluate(() => { window.mockSignInReached = true; window.dispatchEvent(new Event('online')); });
    await page.waitForTimeout(800);
    assert.equal(await dialog.count(), 0, 'not over the command palette');
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'detached' });
    await dialog.waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
  // Someone typing keeps their words: the ask neither opens over them nor takes them, whether the
  // account is read as they type or the palette closes and they start again at once. A draft they
  // leave in the box doesn't hold it back for good.
  {
    const { page, errors, dialog } = await mock([['mode', 'guest'], ['signincheck', 'late']]);
    await page.waitForTimeout(800);
    const box = page.locator('.composer-wrap .vc-text').first();
    const words = () => box.evaluate((e) => e.value ?? e.textContent);
    await box.click();
    await page.keyboard.type('hold on, ', { delay: 60 });
    await page.evaluate(() => { window.mockSignInReached = true; window.dispatchEvent(new Event('online')); });
    await page.keyboard.type('my password reset is broken', { delay: 60 });
    assert.equal(await words(), 'hold on, my password reset is broken');
    assert.equal(await dialog.count(), 0, 'not mid-sentence');
    await page.keyboard.press('Meta+k');
    await page.locator('.command-palette').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.command-palette').waitFor({ state: 'detached' });
    await box.click();
    await page.keyboard.type(' again', { delay: 150 });
    assert.equal(await words(), 'hold on, my password reset is broken again');
    assert.equal(await dialog.count(), 0, 'nor after the palette closes');
    // They stop, with the words unsent: the ask comes, and the words stay.
    await dialog.waitFor();
    await page.screenshot({ path: `${out}/${tag}-asked-after-typing.png` });
    await page.keyboard.type('one more thing');
    await page.keyboard.press('Enter');
    assert.equal(await dialog.locator('input').inputValue(), '', 'letters typed as it opens are no name');
    assert.equal(await dialog.count(), 1, 'nor does Enter answer it');
    assert.equal(await words(), 'hold on, my password reset is broken again', 'the draft is as they left it');
    await dialog.locator('input').click();
    await page.keyboard.type('Sam Rivera');
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'detached' });
    // The keyboard is back in their message.
    await page.keyboard.type('!');
    assert.equal(await words(), 'hold on, my password reset is broken again!');
    assert.deepEqual(errors, []);
    await page.close();
  }
  // A live page open in the chat isn't modal, so it doesn't hold the ask back; expanded, it does.
  {
    const { page, errors, dialog } = await mock([['mode', 'guest']]);
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Not now' }).click();
    await page.evaluate(() => {
      const live = document.createElement('dialog');
      live.id = 'live';
      document.body.append(live);
      live.showModal();
    });
    await reopen(page);
    await page.waitForTimeout(300);
    assert.equal(await dialog.count(), 0, 'not over a modal dialog');
    await page.evaluate(() => { const live = document.getElementById('live'); live.close(); live.show(); live.setAttribute('aria-modal', 'false'); });
    await reopen(page);
    await dialog.waitFor();
    assert.deepEqual(errors, []);
  }
  console.log('host never asked; guest asked at launch, Not now, asked again on open, saved; creator sees how they came in; the ask waits for What\'s new and for typing, not for a live page');
} finally {
  await browser.close();
}
