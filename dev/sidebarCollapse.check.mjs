// python3 scripts/check-ui.py -- node dev/sidebarCollapse.check.mjs OUT_DIR [chromium|webkit]
// Folds the sidebar to its icons and opens it again in the mock app: folded, it is the rail's width,
// shows the Inbox as a bell with its count, a project's initial for each project and no resize
// handle; the open project's icon has a border, and a project's shortcut shows beside the rail, not over its
// icon; the choice survives a reload; opening it restores the width it had.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const engine = process.argv[3] ?? 'chromium';
const tag = `${engine === 'chromium' ? '' : `-${engine}`}${process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : ''}`;

const browser = await { chromium, webkit }[engine].launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const ready = () => page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // With a question waiting, the Inbox has a count to show.
  await page.goto(`${process.env.YOKE_MOCK_URL}?asks`);
  await ready();
  // One read: a redraw can replace the sidebar between finding it and measuring it.
  const width = () => page.evaluate(() => Math.round(document.querySelector('nav.side').getBoundingClientRect().width));
  const open = await width();
  await page.screenshot({ path: join(output, `sidebar-open${tag}.png`) });

  await page.getByRole('button', { name: 'Collapse the sidebar' }).click();
  await page.locator('nav.side.collapsed').waitFor();
  const focused = () => page.evaluate(() => !!document.activeElement?.matches('nav.side .side-toggle'));
  assert.ok(await focused(), 'focus stays on the fold button');
  // The app redraws by itself soon after, which can replace the sidebar.
  const replaced = await page.evaluate(async () => {
    const { render } = await import('/src/app.ts');
    const was = document.querySelector('nav.side');
    render();
    return !was.isConnected;
  });
  assert.ok(replaced, 'the redraw replaces the sidebar');
  assert.ok(await focused(), 'focus stays on the fold button after a redraw');
  const rail = await page.evaluate(() => parseInt(getComputedStyle(document.documentElement).getPropertyValue('--side-w'), 10));
  assert.equal(await width(), rail, 'folded to the rail');
  assert.ok(rail < 80, `the rail is narrow (${rail}px)`);
  assert.equal(await page.locator('.pane-handle.for-side').count(), 0, 'no resize handle while folded');
  const inbox = page.locator('nav.side > button', { hasText: 'Inbox' });
  assert.equal(await inbox.getAttribute('title'), 'Inbox');
  const count = await inbox.locator('.inbox-badge').textContent();
  assert.match(count, /^[1-9][0-9]*$/, 'the bell carries the Inbox count');
  // Folded, every project stays listed, each by its initial.
  const rows = await page.locator('nav.side .proj').count();
  assert.ok(rows > 0, 'the folded sidebar lists projects');
  assert.equal(await page.locator('nav.side .proj .mono').count(), rows, 'every project row has its initial');
  // Each folded row keeps its words as its tooltip.
  for (const name of ['People', 'Library']) assert.equal(await page.locator('nav.side button', { hasText: name }).first().getAttribute('title'), name);
  assert.equal(await page.locator('nav.side .side-top').getByRole('button', { name: 'Search' }).getAttribute('title'), 'Search (F or ⌘K)');
  await page.screenshot({ path: join(output, `sidebar-collapsed${tag}.png`) });
  // The open project alone has a border, which stands out from its icon in every status colour, and an outer line
  // that stands out from the sidebar.
  const projects = page.locator('nav.side .proj');
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.locator(`html[data-theme="${theme}"]`).waitFor({ state: 'attached' });
    const { ringed, borders } = await page.evaluate(() => {
      const rgb = (c) => c.match(/[\d.]+/g).slice(0, 3).map(Number);
      const light = (c) => rgb(c).map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
      const contrast = (a, b) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
      const ring = (row) => getComputedStyle(row.querySelector('.mono')).boxShadow.match(/rgba?\([^)]*\)/g) ?? [];
      const ringed = [...document.querySelectorAll('nav.side .proj')].filter((row) => ring(row).length).map((row) => row.getAttribute('aria-current'));
      const row = document.querySelector('nav.side .proj[aria-current="true"]');
      const mono = row.querySelector('.mono');
      const was = mono.className;
      const borders = ['', 'green', 'gray', 'amber', 'red'].map((status) => {
        mono.className = `mono ${status}`;
        const [border, line] = ring(row);
        return { status, icon: border && contrast(border, getComputedStyle(mono).backgroundColor), side: line && contrast(line, getComputedStyle(row).backgroundColor) };
      });
      mono.className = was;
      return { ringed, borders };
    });
    assert.deepEqual(ringed, ['true'], `${theme}: only the open project has a border`);
    for (const b of borders) assert.ok(b.icon >= 3 && b.side >= 3, `${theme}: the border shows ${JSON.stringify(b)}`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.locator('html[data-theme="light"]').waitFor({ state: 'attached' });
  // Pointed at, each control with a shortcut keeps its icon in full, and the shortcut shows beside the rail.
  const shot = (clip) => page.screenshot({ clip });
  for (const [what, control, picture] of [
    ['Add project', page.locator('nav.side .add-proj'), 'svg'],
    ['Memory', page.locator('nav.side .add[data-shortcut]', { hasText: 'Memory' }), 'svg'],
    ['a project', projects.nth(1), '.mono'],
  ]) {
    for (let tries = 1; ; tries++) {
      // A redraw gives a new control, which for a moment isn't pointed at: its shade and shortcut go, so picture it again.
      const drawn = await control.elementHandle();
      // Only what the icon draws: hovering also changes the row's shade and an outline icon's own.
      const box = await control.locator(picture).boundingBox();
      const beside = { x: rail, y: box.y, width: 30, height: box.height };
      await page.mouse.move(640, 790);
      const before = await shot(beside);
      await control.hover();
      await page.waitForTimeout(300);
      const shows = !(await shot(beside)).equals(before);
      const withPill = await shot(box);
      const hidden = await page.addStyleTag({ content: '[data-shortcut]::after { display: none !important; }' });
      const clear = (await shot(box)).equals(withPill);
      await hidden.evaluate((el) => el.remove());
      if (!(await drawn.evaluate((el) => el.isConnected))) {
        assert.ok(tries < 5, `${what}: redrawn during each of ${tries} tries`);
        continue;
      }
      assert.ok(shows, `${what}: the shortcut shows beside the rail`);
      assert.ok(clear, `${what}: the shortcut covers none of the icon`);
      break;
    }
  }
  await page.screenshot({ path: join(output, `sidebar-collapsed-shortcut${tag}.png`) });
  await page.mouse.move(640, 790);
  // In a list too long for the window, a shortcut stays at its icon's row however far the list is scrolled: pointed
  // at, still pointed at as the list scrolls on, drawn again under a still pointer, and reached with the keyboard.
  await page.setViewportSize({ width: 1280, height: 600 });
  const row = projects.nth(1);
  const list = page.locator('nav.side .side-lists');
  const scrollBy = (by) => list.evaluate((el, y) => { const was = el.scrollTop; el.scrollTop += y; return el.scrollTop - was; }, by);
  // How far the shortcut's middle is from its icon's.
  const off = (control = row, picture = '.mono') => control.evaluate((el, picture) => {
    const pill = getComputedStyle(el, '::after');
    const icon = el.querySelector(picture).getBoundingClientRect();
    const moved = new DOMMatrix(pill.transform).f;
    return pill.display === 'none' ? 'no shortcut' : Math.round(Math.abs(parseFloat(pill.top) + moved + parseFloat(pill.height) / 2 - icon.top - icon.height / 2));
  }, picture);
  const level = async (when, ...what) => {
    await page.waitForTimeout(300);
    const by = await off(...what);
    assert.ok(by <= 1, `${when}: the shortcut is at its icon's row (off by ${by})`);
  };
  const lengthen = await page.addStyleTag({ content: 'nav.side .projects { padding: 90px 0 600px; }' });
  assert.equal(await scrollBy(60), 60, 'the project list scrolls');
  await row.hover();
  await level('scrolled');
  await page.screenshot({ path: join(output, `sidebar-collapsed-scrolled${tag}.png`) });
  assert.equal(await scrollBy(-10), -10);
  await level('scrolled under the pointer');
  // A row the pill had marked would read as changed, and the next message would replace the sidebar and lose focus.
  assert.equal(await page.locator('nav.side [data-shortcut][style]').count(), 0, 'the sidebar itself is left as it was');
  await row.evaluate((el) => el.replaceWith(el.cloneNode(true)));
  await level('drawn again');
  await page.mouse.move(640, 400);
  // Nothing left from the pointer, as for someone who only uses the keyboard.
  await page.evaluate(() => document.documentElement.style.removeProperty('--pill-hover-y'));
  await projects.first().focus();
  // WebKit on a Mac passes over buttons unless Option is held, as Safari does.
  await page.keyboard.press(engine === 'webkit' ? 'Alt+Tab' : 'Tab');
  assert.ok(await row.evaluate((el) => el.matches(':focus-visible')), 'Tab reaches the project');
  await level('focused');
  // Just past the list's top, beside the Projects head, where a shortcut would look like that row's.
  const past = await row.evaluate((el) => Math.ceil(el.getBoundingClientRect().bottom - el.closest('.side-lists').getBoundingClientRect().top));
  assert.equal(await scrollBy(past), past);
  await page.waitForTimeout(300);
  assert.ok(await row.evaluate((el) => parseFloat(getComputedStyle(el, '::after').top) < 0), 'a focused row scrolled out of the list shows no shortcut');
  await scrollBy(-past);
  await level('scrolled back');
  // At the foot of the sidebar, it moves with the window's height.
  const memory = page.locator('nav.side .add[data-shortcut]', { hasText: 'Memory' });
  await memory.focus();
  await page.setViewportSize({ width: 1280, height: 700 });
  await level('after the window grew', memory, 'svg');
  await lengthen.evaluate((el) => el.remove());
  await page.setViewportSize({ width: 1280, height: 800 });
  await memory.blur();
  // The account menu opens whole beside the rail.
  await page.locator('nav.side :is(.account-row[aria-haspopup], .account-more)').first().click();
  const menu = page.locator('.account-menu');
  await menu.waitFor();
  const box = await menu.boundingBox();
  const view = page.viewportSize();
  assert.ok(box.x >= 0 && box.x + box.width <= view.width && box.y >= 0, 'the account menu is on screen');
  await page.screenshot({ path: join(output, `sidebar-collapsed-account${tag}.png`) });
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });

  await page.reload();
  await ready();
  await page.locator('nav.side.collapsed').waitFor();
  await page.getByRole('button', { name: 'Open the sidebar' }).click();
  await page.locator('nav.side:not(.collapsed)').waitFor();
  assert.equal(await width(), open, 'opening restores the width');
  console.log(`PASS ${engine}: sidebar folds to ${rail}px with the Inbox bell${count ? ` (${count})` : ''}, stays folded across a reload, and opens to ${open}px.`);
} finally {
  await browser.close();
}
