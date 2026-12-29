// Headless check: Discuss's Live plays a recorded conversation, and the agents' box fills and changes
// while people are still talking; none of it lands in the chat. In Chromium and WebKit, wide and narrow.
//   python3 scripts/check-ui.py -- node dev/liveTalk.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';

async function check(engine, type) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const shot = (name) => page.screenshot({ path: `${out}/${engine}-${name}.png` });
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&talk`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const tabs = page.getByRole('group', { name: 'Discuss views' });
    const messages = await page.locator('.thread .msg[data-msg]').count();
    await tabs.getByRole('button', { name: 'Live', exact: true }).click();
    const live = page.locator('main.live');
    await shot('1-before');
    await live.getByRole('button', { name: 'Start talking' }).click();
    await live.getByText('Agents are listening.').waitFor();
    const map = live.getByRole('article', { name: 'Garden map, by Wren' });
    await map.getByText('Working on it').waitFor();
    const picture = map.locator('img');
    await picture.waitFor();
    const first = await picture.getAttribute('src');
    const talking = async () => assert.equal(await live.getAttribute('data-talk'), 'on', 'people are still talking');
    await talking();
    await shot('2-first-drawing');
    await live.getByRole('article', { name: 'Open day plan, by Maple' }).getByText('The gate opens').waitFor();
    await map.getByText('Version 2').waitFor();
    assert.notEqual(await picture.getAttribute('src'), first, 'the drawing changed in place');
    assert.ok(await picture.evaluate((i) => i.naturalWidth) > 0, 'the drawing is drawn');
    await talking();
    // The talk goes on while the person looks at the chat, where nothing of it is posted.
    await tabs.getByRole('button', { name: 'Chat', exact: true }).click();
    await tabs.getByRole('button', { name: "Live, you're in it" }).waitFor();
    assert.equal(await page.locator('.thread .msg[data-msg]').count(), messages, 'nothing in the chat');
    await shot('3-chat-while-live');
    await tabs.getByRole('button', { name: "Live, you're in it" }).click();
    const poster = live.getByRole('article', { name: 'Poster, by Wren' });
    await poster.locator('img').waitFor();
    await talking();
    // A redraw of the window leaves what the person scrolled to in place.
    await page.setViewportSize({ width: 760, height: 600 });
    const box = live.locator('.live-talk');
    await box.evaluate((el) => { el.scrollTop = 120; });
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    assert.equal(await box.evaluate((el) => el.scrollTop), 120);
    assert.ok(await box.evaluate((el) => el.scrollWidth <= el.clientWidth), 'nothing spills sideways');
    await shot('4-narrow');
    await page.setViewportSize({ width: 1280, height: 860 });
    await box.evaluate((el) => { el.scrollTop = 0; });
    await live.getByText('Priya asks the neighbours for pots').waitFor();
    await shot('5-late');
    await live.getByRole('button', { name: 'Start talking' }).waitFor();
    assert.equal(await live.getByRole('article').count(), 3, 'what they made stays');
    await shot('6-after');
    // A project where nobody can talk shows its chat, and the window says that is what is open.
    const views = await page.evaluate(async () => {
      const { select, state } = await import('/src/app.ts');
      const { setLiveSource } = await import('/src/liveTalk.ts');
      const { recordedTalk } = await import('/dev/mockLiveTalk.ts');
      const here = state.selected;
      const next = () => new Promise((r) => setTimeout(r, 50));
      setLiveSource({ ...recordedTalk(), offered: (id) => id === here });
      select(state.projects.find((p) => p.id !== here).id);
      await next();
      const there = [state.view, !!document.querySelector('main.chat')];
      select(here);
      state.view = 'live';
      (await import('/src/app.ts')).render();
      await next();
      return [there, state.view];
    });
    assert.deepEqual(views, [['chat', true], 'live']);
    // Losing the project ends the talk, whichever way it went.
    await live.getByRole('button', { name: 'Start talking' }).click();
    await live.getByRole('button', { name: 'Leave' }).waitFor();
    const at = () => page.evaluate(async () => (await import('/src/liveTalk.ts')).liveIn());
    assert.ok(await at());
    await page.evaluate(async () => {
      const { render, state } = await import('/src/app.ts');
      state.projects = state.projects.filter((p) => p.id !== state.selected);
      state.selected = state.projects[0].id;
      render();
    });
    assert.equal(await at(), null, 'the talk of a project that is gone is left');
    // Without calls there is no Live.
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    assert.deepEqual(await tabs.getByRole('button').allTextContents(), ['Chat', 'Sketch']);
    assert.deepEqual(errors, []);
    console.log(`${engine}: ok`);
  } finally { await browser.close(); }
}

const done = await Promise.allSettled([check('chromium', chromium), check('webkit', webkit)]);
for (const r of done) if (r.status === 'rejected') { console.error(r.reason); process.exitCode = 1; }
