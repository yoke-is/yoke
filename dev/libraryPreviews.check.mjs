// python3 scripts/check-ui.py --base origin/main -- node dev/libraryPreviews.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2];
assert.ok(out, 'Pass a screenshot output directory.');
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const before = tag === 'before';
const viewport = { width: 1178, height: 800 };
const browser = await chromium.launch({ headless: true });
const launch = async (query = '') => {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  const origin = new URL(process.env.YOKE_MOCK_URL).origin;
  await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => localStorage.setItem('yoke.library.view', 'compact'));
  await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo&update=none&silent=1&signedin=1${query}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).waitFor();
  return page;
};
const open = (page) => page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
const frames = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const show = async (page, name) => {
  await page.getByRole('group', { name: 'View' }).getByRole('button', { name, exact: true }).click();
  await page.locator(`main.library .lib-items.${name.toLowerCase()}`).waitFor();
};
const item = (page, title) => page.locator('main.library .lib-item').filter({ hasText: title });
const decoded = async (card) => card.locator('.lib-preview.image img').evaluate(async (image) => {
  await image.decode();
  const box = image.getBoundingClientRect();
  const preview = image.parentElement.getBoundingClientRect();
  return { width: image.naturalWidth, height: image.naturalHeight, fits: box.width <= preview.width && box.height <= preview.height };
});
const titles = {
  pdf: 'Design review.pdf',
  image: 'Onboarding screen.png',
  spreadsheet: 'Pricing model Q1.xlsx',
  corrupt: 'Corrupt image.png',
  oversized: 'Oversized image.png',
  offscreen: 'Offscreen image.png',
  shared: 'Shared image.png',
  sharedPdf: 'Shared notes.pdf',
};

try {
  const page = await launch();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const ids = await page.evaluate(async (titles) => {
    const { state } = await import('/src/app.ts');
    const { MAX_BYTES } = await import('/src/libraryLogic.ts');
    const id = state.selected;
    const ipc = window.__TAURI_INTERNALS__;
    const real = ipc.invoke.bind(ipc);
    const add = (title, mime, data) => real('library_add', { id, item: { kind: 'file', title, mime, data } });
    const pdf = await add(titles.pdf, 'application/pdf', btoa('%PDF-1.4\n% Yoke mock: selectable text\n'));
    const corrupt = await add(titles.corrupt, 'image/png', btoa('not a PNG'));
    const oversized = await add(titles.oversized, 'image/png', btoa('over the size limit'));
    const image = (await real('library_list', { id })).find((entry) => entry.title === titles.image);
    const { data } = await real('library_content', { id, item: image.id });
    const offscreen = await add(titles.offscreen, 'image/png', data);
    const shared = await add(titles.shared, 'image/png', data);
    const sharedPdf = await add(titles.sharedPdf, 'application/pdf', btoa('%PDF-1.4\n% Yoke mock: selectable text\n'));
    for (let n = 1; n <= 36; n++) await add(`Archive item ${n}.bin`, 'application/octet-stream', btoa('fixture'));

    const order = [titles.pdf, titles.image, titles.spreadsheet, titles.corrupt, titles.oversized, 'Launch checklist', 'yoke.is', 'Standup voice note'];
    const calls = [];
    const replies = [];
    ipc.invoke = async (command, args, options) => {
      if (command === 'library_list' && args.id === id) {
        const records = await real(command, args, options);
        const front = order.map((title) => records.find((entry) => entry.title === title))
          .map((entry) => entry.id === oversized.id ? { ...entry, size: MAX_BYTES + 1 } : entry);
        return [...front, ...records.filter((entry) => !order.includes(entry.title) && entry.id !== offscreen.id && entry.id !== shared.id && entry.id !== sharedPdf.id), offscreen, { ...shared, host_added: false }, { ...sharedPdf, host_added: false }];
      }
      if (command !== 'library_preview') return real(command, args, options);
      calls.push(args.item);
      const result = args.item === oversized.id ? null : await real(command, args, options);
      replies.push(args.item);
      return result;
    };
    window.libraryPreviewChecks = { calls, replies };
    return { pdf: pdf.id, image: image.id, corrupt: corrupt.id, oversized: oversized.id, offscreen: offscreen.id, shared: shared.id, sharedPdf: sharedPdf.id };
  }, titles);
  const calls = () => page.evaluate(() => window.libraryPreviewChecks.calls);
  await open(page);
  await item(page, titles.pdf).waitFor();
  await frames(page);
  assert.equal(await page.locator('main.library .lib-preview').count(), 0);
  assert.deepEqual(await calls(), [], 'Compact does not request previews');

  for (const density of ['Normal', 'Expanded']) {
    await show(page, density);
    if (!before) {
      const pdf = await decoded(item(page, titles.pdf));
      assert.ok(pdf.fits && pdf.width > 0 && pdf.height > pdf.width, `${density} displays a fitted portrait PDF page`);
      assert.match(await item(page, titles.pdf).locator('img').getAttribute('alt'), /first page/i);
      const image = await decoded(item(page, titles.image));
      assert.ok(image.fits && image.width > 0 && image.height > 0, `${density} displays fitted image pixels`);
      await page.waitForFunction((id) => window.libraryPreviewChecks.replies.includes(id), ids.corrupt);
      for (const title of [titles.corrupt, titles.oversized, titles.spreadsheet]) {
        const card = item(page, title);
        await card.locator('.lib-preview.none').waitFor();
        assert.equal(await card.locator('img, [role="alert"]').count(), 0, `${title} quietly falls back to its icon`);
      }
      const loaded = await calls();
      assert.deepEqual([...loaded].sort(), [ids.pdf, ids.image, ids.corrupt].sort(), 'Only visible eligible items read their previews, once across density changes');
      assert.ok(await item(page, titles.offscreen).evaluate((el) => el.getBoundingClientRect().top > innerHeight));
    }
    await page.mouse.move(viewport.width - 4, 4);
    await page.screenshot({ path: `${out}/library-preview-${density.toLowerCase()}-${tag}.png` });
  }
  if (!before) {
    await item(page, titles.offscreen).scrollIntoViewIfNeeded();
    assert.ok((await decoded(item(page, titles.offscreen))).fits);
    assert.equal((await calls()).filter((id) => id === ids.offscreen).length, 1, 'Scrolling a card into view loads it once');
    const shared = item(page, titles.shared);
    await shared.scrollIntoViewIfNeeded();
    assert.ok((await decoded(shared)).fits, 'An image someone else added shows on its own');
    const sharedPdf = item(page, titles.sharedPdf);
    await sharedPdf.scrollIntoViewIfNeeded();
    await frames(page);
    assert.ok(!(await calls()).includes(ids.sharedPdf), 'Scrolling a PDF someone else added into view does not draw it');
    await page.screenshot({ path: `${out}/library-preview-shared-${tag}.png` });
    await sharedPdf.getByRole('button', { name: `Preview ${titles.sharedPdf}` }).click();
    assert.ok((await decoded(sharedPdf)).fits, 'The owner can preview it');
    await show(page, 'Compact');
    await show(page, 'Normal');
    await item(page, titles.pdf).scrollIntoViewIfNeeded();
    await decoded(item(page, titles.pdf));
    assert.equal((await calls()).filter((id) => id === ids.pdf).length, 1, 'A preview survives Compact and redraws');
  }
  if (before) {
    await item(page, titles.shared).scrollIntoViewIfNeeded();
    await frames(page);
    await page.screenshot({ path: `${out}/library-preview-shared-${tag}.png` });
  }
  assert.deepEqual(errors, []);
  await page.close();

  if (!before) {
    const guest = await launch('&mode=guest&access=viewer');
    await guest.evaluate(() => {
      const ipc = window.__TAURI_INTERNALS__;
      const real = ipc.invoke.bind(ipc);
      window.guestPreviewCalls = 0;
      ipc.invoke = (command, ...args) => {
        if (command === 'library_preview') window.guestPreviewCalls++;
        return real(command, ...args);
      };
    });
    await open(guest);
    await show(guest, 'Expanded');
    assert.ok((await decoded(item(guest, titles.image))).fits, 'Existing guest image preview still works');
    assert.equal(await guest.evaluate(() => window.guestPreviewCalls), 0, 'Guest does not invoke the owner-local raster preview command');
    await guest.close();
  }
  console.log(`Library previews ${tag}: OK`);
} finally {
  await browser.close();
}
