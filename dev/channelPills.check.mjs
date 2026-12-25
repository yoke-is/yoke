// Headless check of the Channels list's pills: a channel's pill is the same size and in the same
// place open or not, with its gear inside it; the pills stand apart; nothing about a channel's
// agents, people or Undo sits under them, and Undo is in the settings the gear opens. A private
// channel's short name shows whole beside a count of unread mentions. From the keyboard too, in a wide window and a narrow chat. All fixture data. SHOT_TAG=before only takes
// the pictures.
//   python3 scripts/check-ui.py --timeout 400 --base origin/main -- node dev/channelPills.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const LONG = 'quarterly planning and budget';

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
    // A channel just added has everything there was to offer: its agents, its people and an Undo.
    await panel.getByRole('button', { name: 'Add a channel' }).click();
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
    for (const how of width < 1000 ? ['sketching', 'terminal open'] : []) {
      const line = await page.evaluate((how) => {
        const wrap = document.querySelector('main.chat > .composer-wrap');
        const drawer = Object.assign(document.createElement('div'), { className: 'term-drawer' });
        if (how === 'sketching') wrap.classList.add('sketching');
        else wrap.after(drawer);
        const note = Object.assign(document.createElement('p'), { className: 'channel-note channel-gone', textContent: "dev isn't in this project any more." });
        document.querySelector('.channel-row[data-channel="c-design"]').closest('li').append(note);
        const notes = [...document.querySelectorAll('.channels li > .channel-note')].map((n) => Math.round(n.getBoundingClientRect().left - n.parentElement.querySelector('.channel-row').getBoundingClientRect().right));
        const tops = new Set([...document.querySelectorAll('.channels .channel-row')].map((x) => Math.round(x.getBoundingClientRect().top)));
        wrap.classList.remove('sketching');
        drawer.remove();
        note.remove();
        return { notes, lines: tops.size };
      }, how);
      assert.ok(line.lines === 1 && line.notes.length > 0 && line.notes.every((gap) => gap >= 0), `${name}: ${how}, each note is beside its pill (${JSON.stringify(line)})`);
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

for (const [engine, width] of [[chromium, 1280], [chromium, 780], [webkit, 1280], [webkit, 780]]) await run(engine, width);
console.log('channel pills check passed');
