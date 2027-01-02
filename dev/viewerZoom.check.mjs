// The image viewer zooms with a pinch, ⌘-scroll, a click and + and −, pans by dragging and by
// scrolling, and starts again at the full picture for the next one. In Chromium and in WebKit, wide and narrow.
//   python3 scripts/check-ui.py --base origin/main -- node dev/viewerZoom.check.mjs OUT_DIR
// A trackpad's pinch can't be made headless: the events each browser sends for one are.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });

async function check(name, engine, [width, height]) {
  const at = `${name} ${width}x${height}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const show = (w, h) => page.evaluate(async ([w, h]) => {
      const { openViewer } = await import('/src/components/attachmentViewer.ts');
      const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
      const g = c.getContext('2d');
      g.fillStyle = '#cfe3d6'; g.fillRect(0, 0, w, h);
      g.fillStyle = '#15140f'; g.font = `${h / 16}px system-ui`;
      for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) g.fillText(`${i + 1}, ${j + 1}`, (i + 0.3) * w / 4, (j + 0.6) * h / 4);
      openViewer({ name: 'Plan.png', picture: c.toDataURL('image/png') }, null, {
        copy: async () => {}, download: async () => true, chat: () => {},
      });
      await document.querySelector('.image-dialog > img').decode();
    }, [w, h]);
    const img = page.locator('.image-dialog > img');
    const plus = page.getByRole('button', { name: 'Zoom in' });
    const minus = page.getByRole('button', { name: 'Zoom out' });
    const box = () => img.boundingBox();
    const near = (a, b, what, by = 1) => assert.ok(Math.abs(a - b) <= by, `${at}: ${what}: ${a}, not ${b}`);
    const same = (a, b, what) => { for (const k of ['x', 'y', 'width', 'height']) near(a[k], b[k], `${what}, ${k}`); };
    /** Where a point of the window falls in the picture, from 0 to 1. */
    const under = (b, p) => [(p[0] - b.x) / b.width, (p[1] - b.y) / b.height];
    const kept = async (from, p, what) => {
      const now = await box();
      under(from, p).forEach((v, i) => near(under(now, p)[i], v, `${what}: the same spot is under the pointer`, 0.005));
    };
    const reset = async () => { await img.dblclick(); same(await box(), fit, 'a double-click on a zoomed picture shows all of it'); };

    await show(2400, 1600);
    const fit = await box();
    const p = [fit.x + fit.width * 0.4, fit.y + fit.height * 0.45];
    assert.equal(await minus.getAttribute('aria-disabled'), 'true', `${at}: nothing to zoom out of`);

    // + and −, which hold still under the pointer.
    const place = await plus.boundingBox();
    await plus.click();
    near((await box()).width, fit.width * 1.5, '+ grows the picture');
    same(await plus.boundingBox(), place, 'the + button holds still');
    await plus.click();
    near((await box()).width, fit.width * 2.25, '+ again');
    await page.screenshot({ path: `${out}/viewer-zoom-${name}-${width}.png` });
    await minus.click();
    await minus.click();
    same(await box(), fit, '− goes back to the full picture');
    for (let i = 0; i < 6; i++) await plus.click();
    near((await box()).width, fit.width * 8, 'the most it grows');
    assert.equal(await plus.getAttribute('aria-disabled'), 'true', `${at}: + says so`);
    await reset();

    // A double-click, at the pointer.
    await page.mouse.dblclick(...p);
    near((await box()).width, fit.width * 2, 'a double-click doubles it');
    await kept(fit, p, 'double-click');

    await reset();

    // One click grows it there, and another shows all of it again; the pointer says which. Each click
    // here is its own, as Playwright sends them; the double-clicks above count as one.
    const pointer = () => img.evaluate((el) => getComputedStyle(el).cursor);
    assert.equal(await pointer(), 'zoom-in', `${at}: the pointer over the full picture`);
    await page.mouse.click(...p);
    near((await box()).width, fit.width * 2, 'a click doubles it');
    await kept(fit, p, 'click');
    assert.equal(await pointer(), 'zoom-out', `${at}: the pointer over a zoomed picture`);
    await page.mouse.click(...p);
    same(await box(), fit, 'another click shows all of it');
    // With Share open, a click on the picture only closes it.
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    await page.locator('.viewer-share-options').waitFor();
    await img.click();
    await page.locator('.viewer-share-options').waitFor({ state: 'hidden' });
    same(await box(), fit, 'a click that closes Share');
    await page.mouse.click(...p);

    // Dragging pans, and stops at the picture's edges.
    const before = await box();
    await page.mouse.move(...p);
    await page.mouse.down();
    await page.mouse.move(p[0] + 30, p[1] + 20, { steps: 4 });
    const during = await box();
    near(during.x, before.x + 30, 'the picture follows the drag across');
    near(during.y, before.y + 20, 'and down');
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.image-scrim')).cursor), 'grabbing', at);
    assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y).tagName, p), 'DIV', `${at}: the pointer is kept off the picture while it is dragged`);
    await page.mouse.move(p[0] + 3000, p[1] + 3000, { steps: 4 });
    await page.mouse.up();
    const end = await box();
    const head = await page.locator('.viewer-head').boundingBox();
    near(end.x, head.x, 'the drag stops at the left edge');
    near(end.y, head.y + head.height, 'and at the top one');
    near(end.width, fit.width * 2, 'letting go of a drag is not a click');
    await page.mouse.move(...p);
    same(await box(), end, 'the pointer let go of it');
    // The controls stay on top of the picture.
    for (const label of ['Close image', 'Copy', 'Zoom in']) {
      assert.ok(await page.getByRole('button', { name: label, exact: true }).evaluate((b) => {
        const r = b.getBoundingClientRect();
        return b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), `${at}: ${label} can be pressed`);
    }
    await reset();

    // A plain scroll moves a zoomed picture, both ways at once, stops at its edges, and doesn't zoom it.
    await page.mouse.dblclick(...p);
    const whole = await box();
    const scrolled = (x, y) => page.waitForFunction(([x, y]) => { const r = document.querySelector('.image-dialog > img').getBoundingClientRect(); return Math.abs(r.x - x) <= 1 && Math.abs(r.y - y) <= 1; }, [x, y]);
    await page.mouse.wheel(25, 15);
    await scrolled(whole.x - 25, whole.y - 15);
    await page.mouse.wheel(-10, 0);
    await scrolled(whole.x - 15, whole.y - 15);
    near((await box()).width, whole.width, 'a scroll keeps the size');
    await page.mouse.wheel(-5000, -5000);
    await scrolled(head.x, head.y + head.height);
    await reset();

    // ⌘-scroll; a plain scroll of the full picture changes nothing. From a picture that already fills the
    // room, where every spot can stay under the pointer: until then a side with room to spare is centered.
    await page.mouse.move(...p);
    await page.mouse.wheel(0, -30);
    same(await box(), fit, 'a plain scroll');
    await page.mouse.dblclick(...p);
    const twice = await box();
    await page.keyboard.down('Meta');
    await page.mouse.wheel(0, -30);
    await page.mouse.wheel(0, -30);
    await page.keyboard.up('Meta');
    await page.waitForFunction((w) => document.querySelector('.image-dialog > img').getBoundingClientRect().width > w * 1.7, twice.width);
    near((await box()).width, twice.width * Math.exp(0.6), '⌘-scroll up zooms in');
    await kept(twice, p, '⌘-scroll');
    await reset();

    // Zooming in the middle of a drag ends the drag: moving on doesn't pull the picture back.
    await page.mouse.dblclick(...p);
    await page.mouse.down();
    await page.mouse.move(p[0] + 30, p[1], { steps: 3 });
    const held = await box();
    await page.keyboard.down('Meta');
    await page.mouse.wheel(0, -30);
    await page.keyboard.up('Meta');
    await page.waitForFunction((w) => document.querySelector('.image-dialog > img').getBoundingClientRect().width > w * 1.2, held.width);
    const grown = await box();
    await page.mouse.move(p[0] + 60, p[1], { steps: 3 });
    same(await box(), grown, 'after a zoom, the drag is over');
    await page.mouse.up();
    await reset();

    // Share's options take room from the picture: zooming closes them, and measures it without them.
    const share = page.getByRole('button', { name: 'Share', exact: true });
    await share.click();
    await page.locator('.viewer-share-options').waitFor();
    await page.mouse.move(...p);
    await page.keyboard.down('Meta');
    await page.mouse.wheel(0, -30);
    await page.keyboard.up('Meta');
    await page.locator('.viewer-share-options').waitFor({ state: 'hidden' });
    near((await box()).width, fit.width * Math.exp(0.3), 'a zoom with Share open');
    await reset();
    await plus.click();
    const plain = await box();
    await reset();
    await share.click();
    await page.locator('.viewer-share-options').waitFor();
    await plus.click();
    same(await box(), plain, '+ with Share open');
    await reset();

    // A pinch.
    const pinch = (type, init) => img.evaluate((el, [type, init, chromium]) => {
      const e = chromium ? new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, ...init })
        : Object.assign(new Event(type, { bubbles: true, cancelable: true }), init);
      el.dispatchEvent(e);
      return e.defaultPrevented;
    }, [type, init, name === 'chromium']);
    const [clientX, clientY] = p;
    await page.mouse.dblclick(...p);
    if (name === 'chromium') {
      for (let i = 0; i < 10; i++) assert.ok(await pinch('wheel', { deltaY: -5, clientX, clientY }), `${at}: the page itself doesn't zoom`);
      near((await box()).width, twice.width * Math.exp(0.5), 'a pinch zooms');
    } else {
      assert.ok(await pinch('gesturestart', { scale: 1, clientX, clientY }), `${at}: the page itself doesn't zoom`);
      for (const scale of [1.2, 0.8, 1.4, 1.65]) await pinch('gesturechange', { scale, clientX, clientY });
      near((await box()).width, twice.width * 1.65, 'a pinch zooms');
    }
    await kept(twice, p, 'pinch');

    // Another window size keeps the picture over the room it has.
    await page.setViewportSize({ width: width - 100, height: height - 60 });
    await page.waitForFunction((w) => document.querySelector('.image-dialog').getBoundingClientRect().width === w, width - 148);
    await page.waitForFunction(() => {
      const [i, d] = ['.image-dialog > img', '.image-dialog'].map((s) => document.querySelector(s).getBoundingClientRect());
      return i.left <= d.left + 1 && i.right >= d.right - 1;
    });
    await page.setViewportSize({ width, height });

    // Taken off the page for another picture and put back, it shows all of itself.
    await page.evaluate(async () => {
      const scrim = document.querySelector('.image-scrim');
      const parent = scrim.parentNode;
      scrim.remove();
      await new Promise((r) => setTimeout(r, 100));
      parent.append(scrim);
    });
    same(await box(), fit, 'put back');
    // Tab reaches both buttons, and Enter works them.
    await plus.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Zoom out', at);
    await page.keyboard.press('Enter');
    same(await box(), fit, 'by keyboard');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Close image', `${at}: Tab goes round`);

    // The next picture, a small one, starts whole, and zoomed has the window's room to grow in.
    await plus.click();
    await page.keyboard.press('Escape');
    assert.equal(await img.count(), 0, `${at}: Escape closes a zoomed picture`);
    await show(300, 200);
    const small = await box();
    near(small.width, 300, 'the next picture starts at its own size');
    await plus.click();
    await plus.click();
    near((await box()).width, 675, 'a small picture grows past its own frame');
    await page.screenshot({ path: `${out}/viewer-zoom-small-${name}-${width}.png` });
    // Released over the backdrop, a drag isn't a click there.
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.down();
    await page.mouse.move(8, height / 2, { steps: 4 });
    await page.mouse.up();
    assert.equal(await img.count(), 1, `${at}: a drag leaves the viewer open`);
    await page.mouse.click(8, height / 2);
    assert.equal(await img.count(), 0, `${at}: a click beside the picture closes the viewer`);
    assert.deepEqual(errors, [], at);
    console.log(`${at}: zooms, pans and starts again`);
  } finally {
    await browser.close();
  }
}

const results = await Promise.allSettled([chromium, webkit].flatMap((engine) => [[1200, 800], [760, 520]].map((size) => check(engine.name(), engine, size))));
for (const r of results) if (r.status === 'rejected') console.error(r.reason);
if (results.some((r) => r.status === 'rejected')) process.exit(1);
