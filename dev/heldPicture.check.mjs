// A request with a picture that waits for the host's Approve shows the picture, not its base64
// text, in Share and in the Inbox, wide and narrow, and a redraw moves nothing. In Chromium and in WebKit.
//   python3 scripts/check-ui.py --base origin/main -- node dev/heldPicture.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

async function check(name, engine, place, width) {
  const browser = await engine.launch({ headless: true });
  const at = `${name}, ${place} at ${width}`;
  try {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(10_000);
    await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&held&relay=up&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    // From here the project's requests come with a picture in Sam's.
    await page.evaluate(() => {
      const c = Object.assign(document.createElement('canvas'), { width: 900, height: 500 });
      const g = c.getContext('2d');
      g.fillStyle = '#f4efe4'; g.fillRect(0, 0, 900, 500);
      g.fillStyle = '#15140f'; g.font = '40px system-ui';
      for (let y = 80; y < 480; y += 60) g.fillText(`Row ${y / 20}: total ${y * 37}`, 60, y);
      const text = `The totals overlap on this screen\n\n![Totals.png](${c.toDataURL('image/png')})`;
      const t = window.__TAURI_INTERNALS__;
      const invoke = t.invoke.bind(t);
      t.invoke = async (cmd, args, ...rest) => {
        const answer = await invoke(cmd, args, ...rest);
        return answer?.held?.length ? { ...answer, held: answer.held.map((x) => (x.id === 'held-sam-1' ? { ...x, text } : x)) } : answer;
      };
    });
    if (place === 'share') await page.locator('.side button.people-invite').click();
    else await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    // Answering the other request reads them again.
    await page.locator(place === 'share' ? '.room-held' : '.inbox-request', { hasText: 'launch checklist' }).getByRole('button', { name: 'Deny' }).dispatchEvent('click');
    const row = page.locator(place === 'share' ? '.room-held' : '.inbox-request', { hasText: 'The totals overlap' });
    await row.waitFor();
    // In one step: a redraw may replace the row between two.
    await row.evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
    await page.evaluate(() => Promise.all([...document.querySelectorAll('.message-image img')].map((i) => i.decode())));
    await page.screenshot({ path: `${out}/held-picture-${place}-${width}-${name}-${tag}.png` });
    const read = () => row.evaluate((el) => {
      const img = el.querySelector('img[alt="Totals.png"]');
      const r = img?.getBoundingClientRect();
      return { text: el.textContent, natural: img?.naturalWidth ?? 0, width: r?.width ?? 0, height: r?.height ?? 0, row: el.getBoundingClientRect().height, overflow: el.scrollWidth - el.clientWidth };
    });
    const was = await read();
    assert.ok(!was.text.includes('base64'), `${at}: the request shows picture data: ${was.text.slice(0, 120)}`);
    assert.ok(was.natural === 900 && was.height === 120 && Math.abs(was.width - 216) < 1 && was.overflow <= 0, `${at}: drawn as a picture: ${JSON.stringify(was)}`);
    if (place === 'inbox') {
      const off = await row.evaluate((el) => {
        const middle = (sel) => { const r = el.querySelector(sel).getBoundingClientRect(); return (r.top + r.bottom) / 2; };
        return ['.inbox-kind', '.inbox-prio'].map((sel) => middle(sel) - middle('.inbox-project'));
      });
      assert.ok(off.every((n) => Math.abs(n) <= 2), `${at}: the icons sit on the first line: ${off}`);
    }
    // Drawn anew, before the new picture has been read.
    const redrawn = await page.evaluate(async (sel) => {
      (await import('/src/app.ts')).render();
      const el = [...document.querySelectorAll(sel)].find((x) => x.textContent.includes('The totals overlap'));
      return el.getBoundingClientRect().height;
    }, place === 'share' ? '.room-held' : '.inbox-request');
    assert.equal(redrawn, was.row, `${at}: a redraw keeps the row's height`);
    const open = row.getByRole('button', { name: 'Enlarge Totals.png' });
    await open.focus();
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Enlarge Totals.png', `${at}: a redraw keeps the keyboard's place`);
    await open.click();
    await page.locator('.image-scrim img[alt="Totals.png"]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.image-scrim').waitFor({ state: 'detached' });
    assert.equal(await row.count(), 1, `${at}: Escape closes only the picture`);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Enlarge Totals.png', `${at}: closing the picture goes back to it`);
    console.log(`${at}: the picture shows, ${was.width}x${was.height}, holds still, opens and closes alone`);
  } finally {
    await browser.close();
  }
}

const results = await Promise.allSettled([['chromium', chromium], ['webkit', webkit]].flatMap(([name, engine]) => [
  check(name, engine, 'share', 1200), check(name, engine, 'inbox', 1200), check(name, engine, 'inbox', 640),
]));
for (const r of results) if (r.status === 'rejected') console.error(r.reason);
if (results.some((r) => r.status === 'rejected')) process.exit(1);
