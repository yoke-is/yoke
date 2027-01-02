// A drag that begins in the blank space past the end of a message's line selects its text, and one
// beside a message's picture or on empty chrome draws the box that captures part of the window. In Chromium and in WebKit.
//   python3 scripts/check-ui.py --base origin/main -- node dev/dragBesideText.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const words = 'The release goes out on Friday.';

/** A picture of a garden plan, as a data URL. */
const drawing = (page) => page.evaluate(() => {
  const c = Object.assign(document.createElement('canvas'), { width: 420, height: 260 });
  const g = c.getContext('2d');
  [['#efe9dc', 0, 0, 420, 260], ['#7f9c6b', 20, 20, 180, 100], ['#a8bf8f', 220, 20, 180, 100], ['#c98f5a', 20, 140, 380, 100]].forEach(([fill, ...at]) => { g.fillStyle = fill; g.fillRect(...at); });
  return c.toDataURL('image/png');
});

async function check(name, engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(60_000);
    await page.addInitScript((events) => localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify(events)), [
      { type: 'posted', id: 'q1', at: 1_001, file: 'q1.md', text: `The first paragraph.\n\n${words}\n\nThe last paragraph.` },
      { type: 'posted', id: 'q2', at: 1_002, file: 'q2.md', text: `The garden plan.\n\n![Garden plan](${await drawing(page)})` },
    ]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread .msg[data-msg] p', { hasText: words }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    const line = await page.evaluate((words) => {
      const p = [...document.querySelectorAll('.thread .msg[data-msg] p')].find((x) => x.textContent === words);
      const range = document.createRange();
      range.selectNodeContents(p);
      const text = range.getBoundingClientRect();
      return { left: text.left, end: text.right, room: p.getBoundingClientRect().right - text.right, y: text.top + text.height / 2 };
    }, words);
    assert.ok(line.room > 60, `${name}: the line ends ${line.room}px before its paragraph does`);
    const from = [line.end + 50, line.y];
    const boxes = page.locator('.yk-box');
    const selected = () => page.evaluate(() => getSelection().toString().trim());

    const drag = async (to, check, keys = []) => {
      for (const k of keys) await page.keyboard.down(k);
      await page.mouse.move(...from);
      await page.mouse.down();
      await page.mouse.move(...to, { steps: 8 });
      await check();
      await page.mouse.up();
      for (const k of keys) await page.keyboard.up(k);
    };
    await drag([line.left + 2, line.y], async () => {
      await page.screenshot({ path: `${out}/drag-beside-text-${name}-${tag}.png` });
      assert.equal(await boxes.count(), 0, `${name}: no capture box over the text`);
      assert.ok(words.endsWith(await selected()) && (await selected()).length > 20, `${name}: selected ${JSON.stringify(await selected())}`);
    });
    // The same Copy popover as a drag begun on the words.
    await page.locator('.yk-copy').waitFor();
    assert.ok((await selected()).length > 20, `${name}: still selected after the release`);
    assert.equal(await page.getByRole('dialog', { name: 'Selection' }).count(), 0, `${name}: nothing was captured`);

    const boxed = async (what) => {
      assert.equal(await boxes.count(), 1, `${name}: ${what} draws the box`);
      assert.equal(await selected(), '', `${name}: ${what} selects nothing`);
      await page.keyboard.press('Escape');
      assert.equal(await boxes.count(), 0, `${name}: Escape takes the box away`);
    };
    // To the right of a message's picture there are no words: the drag back over it takes a picture of it.
    // Found, scrolled to and measured in one step, as a redraw replaces it, until it holds still.
    const pic = await (await page.waitForFunction(() => {
      const img = document.querySelector('.thread .msg[data-msg] .message-image:not(.loading) img');
      if (!img?.naturalWidth) return null;
      img.scrollIntoView({ block: 'nearest' });
      const { x, y, width, height } = img.getBoundingClientRect();
      const at = JSON.stringify({ x, y, width, height }), still = window.pictureAt === at;
      window.pictureAt = at;
      return still && { x, y, width, height };
    }, null, { polling: 200 })).jsonValue();
    const text = [...from];
    from.splice(0, 2, pic.x + pic.width + 60, pic.y + pic.height - 20);
    await drag([pic.x - 10, pic.y + 10], async () => {
      await page.screenshot({ path: `${out}/drag-beside-picture-${name}-${tag}.png` });
      assert.equal(await boxes.count(), 1, `${name}: a drag beside a picture draws the box`);
      assert.equal(await selected(), '', `${name}: a drag beside a picture selects nothing`);
    });
    await page.getByRole('dialog', { name: 'Selection' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Selection' }).waitFor({ state: 'detached' });
    from.splice(0, 2, ...text);
    await page.evaluate((words) => [...document.querySelectorAll('.thread .msg[data-msg] p')].find((p) => p.textContent === words).scrollIntoView({ block: 'nearest' }), words);
    // With ⌥ the space beside the words draws the box.
    await drag([line.left + 2, line.y + 40], () => boxed('an Option-drag beside the words'), ['Alt']);
    // Empty chrome: a spot of the sidebar with nothing in it.
    const blank = await page.evaluate(() => {
      const side = document.querySelector('nav.side');
      const r = side.getBoundingClientRect();
      for (let y = r.bottom - 8; y > r.top; y -= 4) {
        const at = document.elementFromPoint(r.left + r.width / 2, y);
        if (at && side.contains(at) && !at.closest('button, a, input, [role="separator"]') && !at.textContent.trim()) return [r.left + r.width / 2, y];
        if (at === side) return [r.left + r.width / 2, y];
      }
      return null;
    });
    assert.ok(blank, `${name}: no empty spot in the sidebar`);
    from.splice(0, 2, ...blank);
    await drag([blank[0] + 60, blank[1] - 60], () => boxed('a drag on empty chrome'));
    // Text nobody can select is no reason to keep the box away: WebKit names that style only with its prefix.
    from.splice(0, 2, ...await page.evaluate(() => {
      const p = document.createElement('p');
      p.textContent = 'Nonselectable words';
      p.style.cssText = 'position: fixed; left: 450px; top: 500px; width: 400px; margin: 0; user-select: none; -webkit-user-select: none';
      document.querySelector('.thread').append(p);
      return [750, p.getBoundingClientRect().top + 8];
    }));
    await drag([from[0] - 60, from[1] + 40], () => boxed('a drag beside text that cannot be selected'));
    // A first run, with no project open: a drag says why it draws no box.
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=fresh&update=none`);
    await page.locator('main.welcome').waitFor();
    from.splice(0, 2, 40, 800);
    await drag([200, 700], async () => assert.equal(await boxes.count(), 0));
    await page.locator('.toast', { hasText: 'Start a project first.' }).waitFor();
    await page.screenshot({ path: `${out}/drag-first-run-${name}-${tag}.png` });
    // With drag to capture turned off, the same drag says nothing.
    await page.evaluate(() => localStorage.setItem('yoke.drag-capture', '{"off":true}'));
    await page.reload();
    await page.locator('main.welcome').waitFor();
    await drag([200, 700], async () => assert.equal(await boxes.count(), 0));
    assert.equal(await page.locator('.toast', { hasText: 'a project first.' }).count(), 0);
    await page.screenshot({ path: `${out}/drag-first-run-off-${name}-${tag}.png` });
    await page.evaluate(() => localStorage.removeItem('yoke.drag-capture'));
    // The host's iMessage has the words of a task the Inbox lists.
    await page.addInitScript((e) => localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify([e])),
      { type: 'sent', id: 'im1', at: 1_000, context: null, text: '<!-- yoke:imessage {"chat":"c","message":"m"} -->\nMock data for the board' });
    // A shared project on a Mac with projects of its own: the sidebar and Settings are outside its panes.
    await page.goto(`${process.env.YOKE_MOCK_URL}?joined&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    for (const kind of ['view', 'settings']) {
      await page.evaluate(async (kind) => { const { setMode, state } = await import('/src/app.ts'); state.selected = state.joined[0].room; setMode({ kind }); }, kind);
      await page.locator(kind === 'view' ? 'main[data-ask-project]' : 'main .settings-layout').waitFor();
      from.splice(0, 2, 60, 700);
      await drag([160, 640], () => boxed(`a drag on the sidebar beside a shared project's ${kind}`));
    }
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    const task = await page.locator('main .inbox-item', { hasText: 'Mock data for the board' }).boundingBox();
    from.splice(0, 2, task.x - 8, task.y + 2);
    await drag([task.x + task.width - 20, task.y + task.height - 2], async () => assert.equal(await boxes.count(), 1));
    await page.locator('.yk-box-note', { hasText: 'Only you see some of this' }).waitFor();
    console.log(`${name}: a drag beside a line's end selects it, and one on empty chrome draws the box`);
  } finally {
    await browser.close();
  }
}

const results = await Promise.allSettled([check('chromium', chromium), check('webkit', webkit)]);
for (const r of results) if (r.status === 'rejected') console.error(r.reason);
if (results.some((r) => r.status === 'rejected')) process.exit(1);
