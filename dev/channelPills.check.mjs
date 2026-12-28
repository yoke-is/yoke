// Headless check of the Channels list's pills: a channel's pill is the same size and in the same
// place open or not, with its gear inside it; the pills stand apart; nothing about a channel's
// agents, people or Undo sits under them, and Undo is in the settings the gear opens. From the
// keyboard too, in a wide window and a narrow chat. On one line, in a narrow chat, no row runs over
// the next and the whole gear can be pressed, also right after a real scroll, when WebKit would draw
// a scrollbar over the line. All fixture data. SHOT_TAG=before only takes the pictures.
//   python3 scripts/check-ui.py --timeout 400 --base origin/main -- node dev/channelPills.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const LONG = 'quarterly planning and budget';
/** For some people and some agents only, so its pill says both and is wider than most. */
const PRIVATE = 'quarterly numbers';

/** Turn the wheel `by` this much over the channels on one line until `target` is in view, then press
 *  its middle.
 *  Setting `scrollLeft` instead brings up no scrollbar, which in WebKit would lie over the line. */
async function scrollAndPress(page, target, by, name) {
  const at = () => target.evaluate((el) => {
    const r = el.getBoundingClientRect(), line = el.closest('.channels').getBoundingClientRect();
    const dead = Array.from({ length: Math.floor(r.height) }, (_, i) => r.top + i + 0.5).filter((y) => !el.contains(document.elementFromPoint(r.left + r.width / 2, y))).length;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, seen: r.left >= line.left && r.right <= line.right, dead };
  });
  assert.equal((await at()).seen, false, `${name}: it starts out of view`);
  const line = await page.locator('.channels').boundingBox();
  await page.mouse.move(line.x + line.width / 2, line.y + line.height / 2);
  for (let i = 0; i < 80 && !(await at()).seen; i++) {
    await page.mouse.wheel(...by);
    await page.waitForTimeout(40);
  }
  const now = await at();
  assert.ok(now.seen, `${name}: the wheel brings it into view`);
  await page.mouse.click(now.x, now.y);
  return now.dead;
}

async function run(engine, width) {
  const name = `${engine.name()}-${width}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 760 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&demochannels&calm&silent&relay=up&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const panel = page.getByRole('navigation', { name: 'Channels' });
    await panel.locator('.channel-row').first().waitFor();
    await panel.getByRole('button', { name: 'New channel' }).click();
    await panel.getByRole('textbox', { name: 'Channel name' }).fill(PRIVATE);
    await panel.locator('.channel-every').uncheck();
    await panel.locator('.channel-agent').nth(0).check();
    await panel.locator('.channel-agent').nth(1).check();
    await panel.locator('.channel-everyone').uncheck();
    await panel.locator('.channel-person').first().check();
    await panel.getByRole('button', { name: 'Add', exact: true }).click();
    await panel.locator('.channel-row.current', { hasText: PRIVATE }).waitFor();
    // A channel just added has everything there was to offer: its agents, its people and an Undo.
    await panel.getByRole('button', { name: 'New channel' }).click();
    await panel.getByRole('textbox', { name: 'Channel name' }).fill(LONG);
    await panel.getByRole('button', { name: 'Add', exact: true }).click();
    await panel.locator('.channel-row.current', { hasText: LONG }).waitFor();
    if (out) await page.locator('.thread-box').screenshot({ path: `${out}/channel-pills-${name}${tag}.png` });
    // "design" is private: beside a mention count, who it is for gives way, not its name. `count` as
    // channelMentions draws it.
    const mentioned = (count) => page.evaluate((count) => {
      const row = document.querySelector('.channel-row[data-channel="c-design"]');
      row.querySelector('.channel-mentions')?.remove();
      row.append(Object.assign(document.createElement('span'), { className: 'channel-mentions', textContent: count }));
      const cut = (el) => el.scrollWidth - el.clientWidth;
      return { name: cut(row.querySelector('.channel-name')), count: cut(row.lastElementChild) };
    }, count);
    if (out) {
      await mentioned('@12');
      await page.locator('.channels').screenshot({ path: `${out}/channel-pills-mention-${name}${tag}.png` });
    }
    if (process.env.SHOT_TAG === 'before') return;
    for (const open of ['general', 'c-design']) {
      await panel.locator(`.channel-row[data-channel="${open}"]`).click();
      await panel.locator(`.channel-row.current[data-channel="${open}"]`).waitFor();
      for (const count of ['@', '@12']) {
        const cut = await mentioned(count);
        assert.ok(cut.name <= 0 && cut.count <= 0, `${name}: with ${open} open, "design" and its ${count} show whole (${JSON.stringify(cut)} px cut)`);
      }
    }
    await page.evaluate(() => document.querySelector('.channel-row[data-channel="c-design"] .channel-mentions')?.remove());

    const boxes = () => page.evaluate(() => {
      const at = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((n) => Math.round(n * 10) / 10); };
      const list = document.querySelector('.channels ul').getBoundingClientRect();
      const scroll = document.querySelector('.channels').scrollTop;
      return Object.fromEntries([...document.querySelectorAll('.channels .channel-row')].map((r) => {
        const [x, y, w, h] = at(r);
        return [r.dataset.channel, { box: [x, Math.round((y + scroll - list.top) * 10) / 10, w, h], name: at(r.querySelector('.channel-name')).slice(2) }];
      }));
    });
    await panel.locator('.channel-row[data-channel="general"]').click();
    const rest = await boxes();
    // The gear's place takes no letters from a short name beside who its channel is for.
    const cut = await page.evaluate(() => { const n = document.querySelector('.channel-row[data-channel="c-design"] .channel-name'); return n.scrollWidth - n.clientWidth; });
    assert.ok(cut <= 0, `${name}: "design" shows whole (${cut}px cut)`);
    const ids = Object.keys(rest);
    assert.ok(ids.length >= 4, `${name}: a list of channels`);
    for (const id of ids) {
      await panel.locator(`.channel-row[data-channel="${id}"]`).click();
      await panel.locator(`.channel-row.current[data-channel="${id}"]`).waitFor();
      const open = await boxes();
      // `rest` was measured with General open, so each other pill is compared open and not.
      const flat = (all) => Object.entries(all).map(([k, v]) => [k, v.box[2], v.box[3], v.name.join('x')].join(' '));
      assert.deepEqual(flat(open), flat(rest), `${name}: opening ${id} changes no pill's size`);
      if (id === 'general') continue;
      const inside = await page.evaluate(() => {
        const g = document.querySelector('.channels .channel-settings').getBoundingClientRect(), r = document.querySelector('.channels .channel-row.current').getBoundingClientRect();
        const n = document.querySelector('.channels .channel-row.current > :last-child').getBoundingClientRect();
        return { inside: g.left >= r.left && g.right <= r.right && g.top >= r.top && g.bottom <= r.bottom, clear: n.right <= g.left };
      });
      assert.deepEqual(inside, { inside: true, clear: true }, `${name}: ${id}'s gear is inside its pill, clear of what the pill says`);
    }
    const apart = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.channels li')].map((r) => r.getBoundingClientRect());
      return rows.slice(1).map((r, i) => Math.round(Math.max(r.top - rows[i].bottom, r.left - rows[i].right)));
    });
    assert.ok(apart.every((gap) => gap >= 6), `${name}: the pills stand apart (${apart})`);
    assert.equal(await panel.locator('li button:not(.channel-row, .channel-settings)').count(), 0, `${name}: nothing to press under a channel`);

    // Sketching, or an open terminal, in a narrow chat puts the channels on one line: a note there
    // stays clear of its pill.
    if (width < 1000) await panel.locator('.channel-row', { hasText: PRIVATE }).click();
    for (const how of width < 1000 ? ['sketching', 'terminal open'] : []) {
      const line = await page.evaluate((how) => {
        const wrap = document.querySelector('main.chat > .composer-wrap');
        const drawer = Object.assign(document.createElement('div'), { className: 'term-drawer' });
        if (how === 'sketching') wrap.classList.add('sketching');
        else wrap.after(drawer);
        const note = Object.assign(document.createElement('p'), { className: 'channel-note channel-gone', textContent: "dev isn't in this project any more." });
        document.querySelector('.channel-row[data-channel="c-design"]').closest('li').append(note);
        const notes = [...document.querySelectorAll('.channels li > .channel-note')].map((n) => Math.round(n.getBoundingClientRect().left - n.parentElement.querySelector('.channel-row').getBoundingClientRect().right));
        // Left to right: the groups come first in the page and last on the line.
        const items = [...document.querySelectorAll('.channels li')].sort((x, y) => x.getBoundingClientRect().left - y.getBoundingClientRect().left);
        const overlaps = items.flatMap((li, i) => {
          const over = Math.max(...[...li.querySelectorAll('*')].map((el) => el.getBoundingClientRect().right)) - (items[i + 1]?.getBoundingClientRect().left ?? Infinity);
          return over > 0 ? [Math.round(over)] : [];
        });
        const gear = document.querySelector('.channels .channel-settings');
        gear.scrollIntoView({ inline: 'center' });
        const g = gear.getBoundingClientRect();
        const across = Array.from({ length: Math.round(g.width) - 1 }, (_, i) => g.left + 1 + i);
        const covered = across.filter((x) => !gear.contains(document.elementFromPoint(x, g.top + g.height / 2))).length;
        const pill = Math.round(gear.parentElement.getBoundingClientRect().width);
        const words = document.querySelector('.channels .channel-gone').getClientRects()[0].height / parseFloat(getComputedStyle(document.querySelector('.channels .channel-gone')).fontSize);
        const tops = new Set([...document.querySelectorAll('.channels .channel-row')].map((x) => Math.round(x.getBoundingClientRect().top)));
        wrap.classList.remove('sketching');
        drawer.remove();
        note.remove();
        return { notes, lines: tops.size, overlaps, covered, pill, words };
      }, how);
      assert.ok(line.lines === 1 && line.notes.length > 0 && line.notes.every((gap) => gap >= 0), `${name}: ${how}, each note is beside its pill (${JSON.stringify(line)})`);
      assert.ok(line.pill > 220, `${name}: ${how}, the open channel's pill is a wide one (${line.pill}px)`);
      assert.deepEqual(line.overlaps, [], `${name}: ${how}, no row runs over the next`);
      assert.equal(line.covered, 0, `${name}: ${how}, the whole gear can be pressed`);
      assert.ok(line.words < 2, `${name}: ${how}, a note is one line (${line.words} times its letters' size)`);
    }

    // By trackpad, and by a mouse whose wheel turns only up and down.
    for (const by of width < 1000 ? [[60, 0], [0, 60]] : []) {
      await page.evaluate(() => {
        document.querySelector('main.chat > .composer-wrap').after(Object.assign(document.createElement('div'), { className: 'term-drawer' }));
        document.querySelector('.channels').scrollLeft = 0;
      });
      const dead = await scrollAndPress(page, panel.locator('.channel-settings'), by, `${name}: the gear, by ${by}`);
      assert.equal(dead, 0, `${name}: after a scroll, the whole gear can be pressed (${dead}px can't)`);
      await page.locator('.channel-settings-panel').waitFor({ timeout: 3000 });
      await page.keyboard.press('Escape');
      await page.locator('.channel-settings-panel').waitFor({ state: 'detached' });
      await page.evaluate(() => document.querySelector('.term-drawer')?.remove());
    }

    // From the keyboard: the new channel, then its gear, then Undo in its settings.
    const added = panel.locator('.channel-row', { hasText: LONG });
    await added.focus();
    await page.keyboard.press('Enter');
    await panel.locator('.channel-row.current', { hasText: LONG }).waitFor();
    const gear = panel.getByRole('button', { name: `${LONG} settings` });
    await gear.focus();
    await page.keyboard.press('Enter');
    const settings = page.locator('.channel-settings-panel');
    await settings.waitFor();
    assert.equal(await gear.getAttribute('aria-expanded'), 'true');
    if (out) await page.screenshot({ path: `${out}/channel-pills-settings-${name}${tag}.png` });
    await settings.getByRole('button', { name: 'Undo adding it' }).focus();
    await page.keyboard.press('Enter');
    await added.waitFor({ state: 'detached' });
    await settings.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    console.log(`${name}: ${ids.length} pills keep their size`);
  } finally {
    await browser.close();
  }
}

/** An invited person's narrow window while they sketch: a row with a note is wider than the others,
 *  and neither runs over the next row nor wraps the note. */
async function invited(engine) {
  const name = `${engine.name()}-invited`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 760 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&demochannels&channelagents&calm&silent&relay=up&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.window.compact-guest .channels .channel-row[data-channel="c-design"]').waitFor();
    const line = await page.evaluate(() => {
      document.querySelector('main.chat > .composer-wrap').classList.add('sketching');
      const row = [...document.querySelectorAll('.channels li')].find((li) => li.querySelector('.channel-row') && li.nextElementSibling);
      const note = Object.assign(document.createElement('p'), { className: 'channel-note channel-gone', textContent: "dev isn't in this project any more." });
      row.append(note);
      const right = Math.max(...[...row.querySelectorAll('*')].map((el) => el.getBoundingClientRect().right));
      return {
        wide: Math.round(right - row.getBoundingClientRect().left),
        over: Math.round(right - row.nextElementSibling.getBoundingClientRect().left),
        words: note.getBoundingClientRect().height / parseFloat(getComputedStyle(note).fontSize),
      };
    });
    assert.ok(line.words < 2, `${name}: a note is one line (${line.words} times its letters' size)`);
    assert.ok(line.wide > 220 && line.over <= 0, `${name}: a wide row ends before the next (${JSON.stringify(line)})`);
    // Not sketching: the line scrolls in a narrower window.
    const channels = '.channels > ul li:last-child .channel-row', groups = '.group-list li:last-child .channel-row';
    const pressLast = async (how, by, row) => {
      const last = page.locator(row);
      await last.waitFor();
      const dead = await scrollAndPress(page, last, by, `${name}: ${how}, the last channel`);
      assert.equal(dead, 0, `${name}: ${how}, after a scroll the whole channel can be pressed (${dead}px can't)`);
      await page.locator(`${row}.current`).waitFor({ timeout: 3000 });
    };
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.setViewportSize({ width: 240, height: 760 });
    await pressLast('not sketching', [0, 60], channels);
    await page.setViewportSize({ width: 420, height: 760 });
    await page.locator('.channel-row[data-channel="general"]').click();
    await page.evaluate(() => { document.querySelector('.channels').scrollLeft = 0; });
    // Sketching for real keeps the class on; a redraw here takes it off again.
    await page.evaluate(() => {
      const sketch = () => document.querySelector('main.chat > .composer-wrap:not(.sketching)')?.classList.add('sketching');
      new MutationObserver(sketch).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
      sketch();
    });
    // The groups come last on the one line.
    await pressLast('sketching', [60, 0], groups);
    await page.locator('.channel-row[data-channel="general"]').click();
    await page.evaluate(() => { document.querySelector('.channels').scrollLeft = 0; });
    await pressLast('sketching, by an up and down wheel', [0, 60], groups);
    console.log(`${name}: a wide row keeps clear of the next, and a channel can be pressed after a scroll`);
  } finally {
    await browser.close();
  }
}

for (const [engine, width] of [[chromium, 1280], [chromium, 780], [webkit, 1280], [webkit, 780]]) await run(engine, width);
if (process.env.SHOT_TAG !== 'before') for (const engine of [chromium, webkit]) await invited(engine);
console.log('channel pills check passed');
