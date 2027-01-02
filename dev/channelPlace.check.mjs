// python3 scripts/check-ui.py -- node dev/channelPlace.check.mjs
// Switching channels takes the reader back to where they were reading in each one, in Chromium and
// WebKit: the message at the top of the view sits where it did, whatever came in, grew late or was
// deleted meanwhile. A channel left at its end opens at its end, one opened for the first time too,
// and a channel of the same name in another project keeps a place of its own.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const HERE = '01SEEDLOCAL';
const OTHER = '01SEEDREMOTEREPO';
const long = 'A long paragraph of the message. '.repeat(18);
// Questions, since plain news from an agent folds under one line.
const general = Array.from({ length: 60 }, (_, i) => ({ type: 'posted', id: `g${i}`, at: 1_000 + i, file: `g${i}.md`, text: `General ${i}? ${long}` }));

/** In the page: the first message that starts in the view, where, and how far the end is. */
const place = () => {
  const t = document.querySelector('.thread');
  const view = t.getBoundingClientRect();
  const m = [...t.querySelectorAll('[data-msg]')].find((e) => e.getBoundingClientRect().top >= view.top);
  return { msg: m?.dataset.msg, top: m ? m.getBoundingClientRect().top - view.top : null, scrollTop: t.scrollTop, left: t.scrollHeight - t.clientHeight - t.scrollTop };
};

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/beads\.local\.json.*access control/.test(e.message)) errors.push(e.message); });
    await page.addInitScript(([ids, events]) => { for (const id of ids) localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)); }, [[HERE, OTHER], general]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    /** Wait for the page to have read message `id` (or `n` messages) of project `project`. */
    const heard = (project, want) => page.evaluate(async ([project, want]) => {
      const { chat } = await import('/src/chat.ts');
      const there = () => { const events = chat.threads.get(project) ?? []; return typeof want === 'number' ? events.length >= want : events.some((e) => e.id === want); };
      for (let i = 0; i < 200 && !there(); i++) await new Promise((r) => setTimeout(r, 100));
      if (!there()) throw new Error(`the page never read ${want} in ${project}`);
    }, [project, want]);
    const settle = () => page.waitForTimeout(500);
    // The same channel name in both projects, each with messages of its own.
    await page.evaluate(async ([ids, long]) => {
      const { call } = await import('/src/app.ts');
      for (const id of ids) {
        const { channel } = await call('channel_add', { id, name: 'launch' });
        for (let i = 0; i < 40; i++) await call('chat_send', { id, to: id, text: `Launch ${i}. ${long}`, channel: channel.id });
      }
    }, [[HERE, OTHER], long]);
    const project = async (id) => {
      await page.evaluate(async (id) => { (await import('/src/app.ts')).select(id); await (await import('/src/app.ts')).setView('chat'); }, id);
      await settle();
    };
    const show = async (name) => {
      const row = page.locator('.channels .channel-row', { hasText: name });
      await row.click();
      await page.locator('.channels .channel-row.current', { hasText: name }).waitFor();
      await settle();
      return page.evaluate(place);
    };
    const read = async (up) => {
      await page.evaluate((up) => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight - t.clientHeight - up; }, up);
      // The channel opened with its newest 30 messages. It draws the rest, all of them here, once the reader
      // has left the end and is still: over a second later on a busy Mac, and their place is measured after.
      await page.locator('.thread .chat-earlier').waitFor({ state: 'detached' });
      await settle();
      const at = await page.evaluate(place);
      assert.ok(at.msg && at.left > 500, `the reader is up the thread (${JSON.stringify(at)})`);
      return at;
    };
    const same = (now, was, what) => {
      console.log(`${engine.name()}: ${what}: ${was.msg} at ${was.top.toFixed(1)}px -> ${now.msg} at ${now.top?.toFixed(1)}px`);
      assert.equal(now.msg, was.msg, `${engine.name()}: ${what}`);
      assert.ok(Math.abs(now.top - was.top) <= 1, `${engine.name()}: ${what}: moved ${now.top - was.top}px`);
    };
    const record = (event) => page.evaluate(async ([id, event]) => { await (await import('/src/app.ts')).call('chat_record', { id, event }); }, [HERE, event]);

    // The channels were added behind the page's back: the page is told of each project's, as the app tells it.
    await page.evaluate(async (ids) => { const { emit } = await import('/@id/@tauri-apps/api/event'); for (const id of ids) await emit('channels-changed', id); }, [HERE, OTHER]);
    for (const id of [OTHER, HERE]) {
      await project(id);
      await heard(id, 100);
    }
    await page.locator('.channels .channel-row', { hasText: 'launch' }).waitFor();

    const generalAt = await read(2600);
    const first = await show('launch');
    assert.ok(first.left <= 1, `${engine.name()}: a channel opened for the first time shows its end (${JSON.stringify(first)})`);
    const launchAt = await read(1500);
    same(await show('General'), generalAt, 'back in General');
    same(await show('launch'), launchAt, 'back in launch');

    await project(OTHER);
    const other = await show('launch');
    assert.ok(other.left <= 1, `${engine.name()}: the other project's launch has no place yet (${JSON.stringify(other)})`);
    const otherAt = await read(3000);
    await show('General');
    await project(HERE);
    same(await show('General'), generalAt, "General after the other project's channels");
    same(await show('launch'), launchAt, "launch after the other project's launch");

    // Messages come into General while launch is on screen, then something above the reader grows.
    await record({ type: 'posted', id: 'late', at: Date.now(), file: 'late.md', text: `Came in while away. ${long}` });
    await heard(HERE, 'late');
    same(await show('General'), generalAt, 'General with a new message below');
    assert.ok(await page.locator('.chat-new-messages').isVisible(), `${engine.name()}: the message that came in is offered`);
    await page.evaluate((msg) => {
      const all = [...document.querySelectorAll('.thread [data-msg]')];
      all[all.findIndex((m) => m.dataset.msg === msg) - 1].style.paddingBottom = '240px';
    }, generalAt.msg);
    await settle();
    same(await page.evaluate(place), generalAt, 'General after a late picture above');

    // A post they are reading isn't folded away while they are in another channel, though agents
    // posted more since; one read in a line they opened stays in it.
    for (let i = 0; i < 8; i++) await record({ type: 'posted', id: `more${i}`, at: Date.now() + i, file: `more${i}.md`, text: `More ${i}${i ? '?' : '.'} ${long}` });
    await heard(HERE, 'more7');
    const readPost = async (key) => {
      await page.evaluate((key) => { const t = document.querySelector('.thread'); t.scrollTop += document.querySelector(`.thread [data-msg="${key}"]`).getBoundingClientRect().top - t.getBoundingClientRect().top - 20; }, key);
      await settle();
      const at = await page.evaluate(place);
      assert.equal(at.msg, key, `${engine.name()}: reading ${key} (${JSON.stringify(at)})`);
      return at;
    };
    const folded = () => page.locator('.thread .chat-fold [data-msg="late#0"]').count();
    await page.locator('.thread .of-posts:has([data-msg="late#0"]) > summary').click();
    await settle();
    const lateAt = await readPost('late#0');
    await show('launch');
    same(await show('General'), lateAt, 'General, reading a post in a line they opened');
    assert.equal(await folded(), 1, `${engine.name()}: the opened line keeps its posts`);
    // Unfolded, as a post is that was on screen when a newer one came.
    await page.locator('.thread .of-posts:has([data-msg="late#0"]) > summary').click();
    await settle();
    await record({ type: 'posted', id: 'newest', at: Date.now() + 20, file: 'newest.md', text: `Newest. ${long.repeat(8)}` });
    await heard(HERE, 'newest');
    await page.evaluate(() => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight; });
    await page.locator('.thread [data-msg="newest#0"]').waitFor({ state: 'attached' });
    await settle();
    // A question shows whole, so this leaves room to scroll the post above it to the top.
    await record({ type: 'posted', id: 'room', at: Date.now() + 20, file: 'room.md', text: `Room below? ${long.repeat(8)}` });
    await heard(HERE, 'room');
    await settle();
    const newestAt = await readPost('newest#0');
    await record({ type: 'posted', id: 'after', at: Date.now() + 21, file: 'after.md', text: `After it. ${long}` });
    await heard(HERE, 'after');
    await settle();
    await show('launch');
    same(await show('General'), newestAt, 'General, reading a post agents have posted after');
    // Back to where the rest of this check goes on from.
    await readPost(generalAt.msg);

    // The message they were reading is deleted while they are away.
    await show('launch');
    await page.evaluate(async ([id, message]) => { await (await import('/src/app.ts')).call('chat_cancel', { id, message, delete: true }); }, [HERE, launchAt.msg.split('#')[0]]);
    await page.waitForTimeout(2500);
    await show('General');
    const gone = await show('launch');
    assert.equal(await page.locator(`.thread [data-msg="${launchAt.msg}"]`).count(), 0, `${engine.name()}: the message they were reading is gone`);
    console.log(`${engine.name()}: ${launchAt.msg} deleted: ${launchAt.left}px from the end -> ${gone.left}px`);
    // By the distance to the end: older messages drawn above meanwhile change scrollTop, not what is in view.
    assert.ok(Math.abs(gone.left - launchAt.left) < 400 && gone.scrollTop > 500, `${engine.name()}: near where they were once that message is gone (${JSON.stringify(gone)})`);

    // Left at the end, a channel follows its end.
    await page.evaluate(() => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight; });
    await settle();
    await show('General');
    const end = await show('launch');
    assert.ok(end.left <= 1, `${engine.name()}: a channel left at its end opens there (${JSON.stringify(end)})`);

    await project(OTHER);
    same(await show('launch'), otherAt, "the other project's launch");
    assert.deepEqual(errors, [], `${engine.name()}: no page errors`);
  } finally {
    await browser.close();
  }
}

await Promise.all([chromium, webkit].map(run));
console.log('ok');
