import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/epicLanes.check.mjs
// The board has no Epics column: each open epic sits once in a status lane, the one its status names.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.BOARD_SHOTS ?? mkdtempSync(join(tmpdir(), 'epic-lanes-'));
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.board-view .card').first().waitFor();
  await page.screenshot({ path: `${out}/epic-lanes-${tag}.png` });
  const column = await page.locator('.board-view .epics').count();
  const inLanes = await page.locator('.board-view .lane .epic-card').evaluateAll((cs) =>
    cs.map((c) => ({ id: c.dataset.bead, lane: c.closest('.lane').dataset.column, status: c.dataset.status, drag: c.hasAttribute('data-drag') })),
  );
  console.log({ screenshots: out, column, inLanes });
  assert.equal(column, 0, 'The board has no Epics column');
  assert(inLanes.length > 0, 'The mock board has epics');
  for (const c of inLanes) assert.equal(inLanes.filter((o) => o.id === c.id).length, 1, `${c.id} sits in exactly one lane`);
  for (const c of inLanes) {
    assert.equal(c.lane, c.status, `${c.id} sits in the lane its status names`);
  }
  // An epic's card is tinted, a task's is white, whatever the Mac's appearance (the app has one theme).
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    const colours = (sel) => page.locator(sel).evaluateAll((cs) => [...new Set(cs.map((c) => getComputedStyle(c).backgroundColor))]);
    assert.deepEqual(await colours('.board-view .lane .card:not(.epic-card)'), ['rgb(255, 255, 255)'], `task cards, ${colorScheme}`);
    assert.deepEqual(await colours('.board-view .lane .epic-card'), ['rgb(229, 239, 250)'], `epic cards, ${colorScheme}`);
    await page.screenshot({ path: `${out}/epic-lanes-${tag}-${colorScheme}.png` });
  }
  // It says EPIC, and its status badge names the lane it sits in.
  const said = await page.locator('.board-view .lane .epic-card').evaluateAll((cs) => cs.map((c) => [c.dataset.status, c.querySelector('.epic-kind')?.textContent, c.querySelector('.epic-status')?.textContent]));
  assert.deepEqual(said, [['backlog', 'EPIC', 'Backlog'], ['blocked', 'EPIC', 'Blocked']], 'each epic card says it is an epic, and its status');
  // The copy that follows the pointer keeps its kind's colour. It is put back down where it was.
  for (const [sel, want] of [['.epic-card[data-drag]', 'rgb(229, 239, 250)'], ['.card[data-drag]:not(.epic-card)', 'rgb(255, 255, 255)']]) {
    const box = await page.locator(`.board-view .lane ${sel}`).first().boundingBox();
    const [x, y] = [box.x + box.width / 2, box.y + box.height - 8];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y + 10, { steps: 4 });
    assert.equal(await page.locator('.card-ghost').evaluate((g) => getComputedStyle(g).backgroundColor), want, `the lifted ${sel}`);
    if (want !== 'rgb(255, 255, 255)') {
      // The lifted epic shows its title alone: what is seen in it, by class, with its words.
      const shown = await page.locator('.card-ghost').evaluate((g) => {
        const seen = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
        return [...g.children].filter(seen).map((e) => [e.className, e.innerText.trim()]);
      });
      const title = await page.locator(`.board-view .lane ${sel} .t`).first().innerText();
      console.log({ liftedEpic: shown });
      assert.deepEqual(shown, [['t', title]], 'the lifted epic shows its title alone');
    }
    await page.screenshot({ path: `${out}/lifted-${want === 'rgb(255, 255, 255)' ? 'task' : 'epic'}-${tag}.png` });
    await page.mouse.up();
  }
} finally { await browser.close(); }
