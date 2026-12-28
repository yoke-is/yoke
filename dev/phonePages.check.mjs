// The iPhone app's real page (mobile.html) with a stand-in for its Rust core: the person's own hosted
// pages under their projects, what a tap opens, and what a refusal says.
// python3 scripts/check-ui.py -- node dev/phonePages.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const url = new URL('/mobile.html', process.env.YOKE_MOCK_URL).href;
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });

/** In the page: answers `invoke` as src-tauri-ios does. */
function core({ link, pages }) {
  const person = { sub: 'u1', name: 'Sam', email: 'sam@example.com' };
  window.core = { opened: [], refuse: null };
  const answers = {
    account_state: () => ({ kind: 'signed_in', person }),
    link_state: () => link,
    control_state: () => ({ version: 1, projects: [{ id: 'p1', name: 'Garden plan', agents: [{}, {}] }], boards: {}, threads: {}, asks: [] }),
    own_pages: () => pages,
    open_page: ({ name }) => {
      if (window.core.refuse) throw window.core.refuse;
      window.core.opened.push(name);
    },
    'plugin:app|version': () => '0.1.0',
    'plugin:event|listen': () => 1,
  };
  window.__TAURI_INTERNALS__ = { transformCallback: () => 1, invoke: async (cmd, args) => answers[cmd]?.(args) ?? null };
}

const PAGES = [
  { id: 'p1', name: 'ydp-1', label: 'garden' },
  { id: 'p1.shop', name: 'ydp-2', label: 'a-shop-with-a-very-long-name-that-goes-past-the-edge-of-a-small-phone' },
];
for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch();
  const open = async (given, width = 390) => {
    const page = await browser.newPage({ viewport: { width, height: 844 }, deviceScaleFactor: 2 });
    page.on('pageerror', (e) => { throw e; });
    await page.addInitScript(core, { link: { kind: 'connected', mac: 'studio' }, pages: PAGES, ...given });
    await page.goto(url);
    await page.getByRole('heading', { name: 'Projects' }).waitFor();
    return page;
  };
  const list = (page) => page.getByRole('list', { name: 'Your pages' });
  const shot = async (page, name) => out && page.screenshot({ path: `${out}/${engine}-${name}.png` });

  const page = await open({});
  assert.deepEqual(await list(page).getByRole('button').allTextContents(), ['Garden plan', 'A shop with a very long name that goes past the edge of a small phone']);
  await shot(page, 'pages');
  await list(page).getByRole('button', { name: 'Garden plan' }).click();
  await page.waitForFunction(() => window.core.opened.length === 1);
  assert.deepEqual(await page.evaluate(() => window.core.opened), ['ydp-1']);
  await page.evaluate(() => { window.core.refuse = "This page isn't up any more."; });
  await list(page).getByRole('button', { name: 'Garden plan' }).click();
  await page.getByRole('alert').filter({ hasText: "This page isn't up any more." }).waitFor();
  await shot(page, 'refused');
  await page.getByRole('navigation').getByRole('button', { name: 'Waiting' }).click();
  assert.equal(await list(page).count(), 0);

  // The Mac being off doesn't matter to a page, and the narrowest iPhone shows it whole.
  const away = await open({ link: { kind: 'offline', mac: 'studio' } }, 320);
  await list(away).waitFor();
  for (const row of await list(away).getByRole('button').all()) {
    const box = await row.boundingBox();
    assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= 320, JSON.stringify(box));
  }
  await shot(away, 'mac-off');
  const none = await open({ pages: [] });
  assert.equal(await none.getByText('Your pages').count(), 0);
  await browser.close();
}
console.log('phone pages: listed under projects, opened by name, refused in words, in Chromium and WebKit');
