// Checks the chat rail while a long conversation scrolls, then drags its thumb.
// Run through scripts/check-ui.py; OUT_DIR receives same-size before/after screenshots.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';
const out = process.argv[2];
assert.ok(out, 'pass an evidence folder');
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG || 'after';
const failures = [];
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(() => {
      Document.prototype.hasFocus = () => false;
      localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify(Array.from({ length: 100 }, (_, i) => [
        { type: 'sent', id: `rail-${i}`, at: Date.now() - (100 - i) * 60000, text: `Message ${i + 1}: ` + 'Let us keep the next step clear for everyone. '.repeat(1 + i % 6), to: '01SEEDLOCAL', label: 'AD' },
        { type: 'reply', id: `rail-${i}`, at: Date.now() - (100 - i) * 60000 + 1000, file: `rail-${i}.md`, seq: null, is_final: true, text: 'The next step is ready to review.' },
      ]).flat()));
    });
    await page.goto(`${process.env.YOKE_MOCK_URL}?prompts=120&people&mentioned&asks&relay=up&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.rail-line i.cur').waitFor();
    await page.waitForTimeout(800);
    await page.evaluate(() => {
      const t = document.querySelector('.thread');
      t.scrollTop = (t.scrollHeight - t.clientHeight) * .45;
    });
    await page.waitForTimeout(300);
    await page.mouse.move(100, 100);
    await page.screenshot({ path: `${out}/rail-thumb-${name}-${tag}.png` });
    const samples = await page.evaluate(async () => {
      const t = document.querySelector('.thread');
      const start = t.scrollTop;
      const rows = [];
      t.scrollBy({ top: 1000, behavior: 'smooth' });
      const began = performance.now();
      let redrawn = false;
      const first = document.querySelector('.rail-line').firstElementChild;
      let resized = false;
      while (performance.now() - began < 1500) {
        await new Promise(requestAnimationFrame);
        const thumb = document.querySelector('.rail-line i.cur');
        const reading = document.querySelector('.rail-line i.reading');
        rows.push({ scroll: t.scrollTop, y: parseFloat(thumb.style.top), reading: reading ? getComputedStyle(reading).opacity : null });
        if (!resized && t.scrollTop > start + 10 && t.scrollTop < start + 990) { t.style.paddingBottom = '9px'; resized = true; }
        redrawn ||= resized && document.querySelector('.rail-line').firstElementChild !== first;
      }
      return { rows, start, end: t.scrollTop, redrawn, view: t.clientHeight, total: t.scrollHeight };
    });
    const moving = samples.rows.filter((r, i, a) => i && r.scroll > a[i - 1].scroll + .1);
    const changes = moving.filter((r, i) => i && r.y > moving[i - 1].y + .00001).length;
    const beforeDrag = await page.locator('.thread').evaluate((t) => t.scrollTop);
    const thumb = await page.locator('.rail-line i.cur').boundingBox();
    await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
    await page.mouse.down();
    await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2 + 24, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    const afterDrag = await page.locator('.thread').evaluate((t) => t.scrollTop);
    const aligned = await page.evaluate(() => {
      const t = document.querySelector('.thread');
      const p = [...t.querySelectorAll('.msg.me')].find((e) => e.offsetTop > 16 && e.offsetTop < t.scrollHeight - t.clientHeight);
      if (!p) throw new Error('no interior message to align');
      t.scrollTop = p.offsetTop / t.scrollHeight * (t.scrollHeight - t.clientHeight);
      t.dispatchEvent(new Event('scroll'));
      const thumb = document.querySelector('.rail-line i.cur');
      const reading = document.querySelector('.rail-line i.reading');
      return { thumb: parseFloat(thumb.style.top), tick: reading && parseFloat(reading.style.top), opacity: reading && getComputedStyle(reading).opacity };
    });
    await page.mouse.move(100, 100);
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${out}/rail-thumb-${name}-${tag}-aligned.png` });
    await page.keyboard.press('Alt+ArrowDown');
    const stepped = await page.evaluate(() => {
      const thumb = document.querySelector('.rail-line i.cur');
      const reading = document.querySelector('.rail-line i.reading');
      return { thumb: parseFloat(thumb.style.top), tick: reading && parseFloat(reading.style.top) };
    });
    writeFileSync(`${out}/rail-thumb-${name}-${tag}.json`, JSON.stringify({ samples, moving: moving.length, changes, beforeDrag, afterDrag, aligned, stepped, errors }, null, 2));
    try {
      assert.ok(samples.total > samples.view * 5, `${name}: long conversation`);
      assert.ok(samples.redrawn, `${name}: redraw during smooth scroll`);
      assert.ok(Math.abs(samples.end - samples.start - 1000) <= 2, `${name}: smooth scroll finishes across redraw`);
      assert.ok(moving.length >= 3, `${name}: sampled real smooth movement`);
      assert.ok(changes >= moving.length - 2, `${name}: thumb moves on each scrolling frame (${changes}/${moving.length})`);
      for (const r of samples.rows) assert.ok(Math.abs(r.y - r.scroll / (samples.total - samples.view) * samples.view) < .1, `${name}: thumb follows continuous scroll position`);
      assert.ok(afterDrag > beforeDrag + 100, `${name}: dragging scrolls the chat`);
      assert.ok(Math.abs(aligned.thumb - aligned.tick) < .1, `${name}: reading tick and thumb align`);
      assert.equal(aligned.opacity, '1', `${name}: current tick visible without hover`);
      assert.ok(stepped.tick > aligned.tick, `${name}: keyboard advances to the next message`);
      assert.ok(Math.abs(stepped.thumb - stepped.tick) < .1, `${name}: keyboard target matches the reading tick`);
      assert.deepEqual(errors, []);
      console.log(`${name}: PASS smooth frames=${moving.length}; thumb changes=${changes}; drag=${Math.round(afterDrag - beforeDrag)}px; alignment=${Math.abs(aligned.thumb - aligned.tick).toFixed(3)}px`);
    } catch (e) { failures.push(e.message); console.error(e.message); }
  } finally { await browser.close(); }
}
assert.deepEqual(failures, []);
