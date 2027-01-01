// Headless check: a card in the right-hand panel (a person, a thread, a product, a memory, a task) can be dragged almost
// to the far side of the window, the chat under it is covered, not crushed, and its handle still
// narrows it again. A width picked in a big window still leaves some of the view in a small one.
//   python3 scripts/check-ui.py --timeout 240 -- node dev/sidePanelWidth.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { inApp } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&relay=up&people&dms&personpanel&library=demo`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const drag = async (handle, x) => {
      const b = await handle.boundingBox();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, b.y + b.height / 2, { steps: 6 });
      await page.mouse.up();
    };
    // How much of the main view shows left of the panel, and whether anything of it is drawn over the panel.
    const see = (selector, view = '.window > main') => page.evaluate(([s, v]) => {
      const main = document.querySelector(v).getBoundingClientRect();
      const el = document.querySelector(s), r = el.getBoundingClientRect();
      const over = [];
      for (let x = r.left + 6; x < Math.min(r.right, main.right); x += 12) for (let y = r.top + 6; y < r.bottom; y += 12) {
        const at = document.elementFromPoint(x, y);
        if (at && !el.contains(at)) over.push(at.className);
      }
      return { showing: Math.round(r.left - main.left), main: Math.round(main.width), width: Math.round(r.width), inWindow: r.right <= innerWidth + 1, over: [...new Set(over)] };
    }, [selector, view]);
    const wide = async (name, selector, handle, most, view) => {
      await drag(page.locator(`${selector} ${handle}`), 0);
      await page.mouse.move(5, 5);
      const at = await see(selector, view);
      console.log(engine.name(), name, JSON.stringify(at));
      if (engine === chromium) await page.screenshot({ path: `${out}/${name}${tag}.png` });
      assert.ok(at.showing <= most && at.showing > 0, `${name}: ${at.showing}px of the view shows beside it; want 1 to ${most}`);
      assert.ok(at.inWindow, `${name}: it stays inside the window`);
      assert.deepEqual(at.over, [], `${name}: nothing of the view is drawn over it`);
      return at;
    };
    // The sidebar's width follows the window in its resize event, which comes before a frame is drawn.
    const resize = async (width) => {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForFunction((w) => innerWidth === w, width);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
    // The width picked in a large window, then opened in smaller ones: part of the view shows, the whole
    // panel is on screen, and the first small drag narrows it.
    const smaller = async (name, selector, view) => {
      for (const width of [1280, 760]) {
        await resize(width);
        const small = await see(selector, view);
        if (engine === chromium) await page.screenshot({ path: `${out}/${name}-${width}${tag}.png` });
        assert.deepEqual([small.showing, small.inWindow, small.over], [64, true, []], `${name}: in a ${width}px window it leaves some of the view`);
      }
      await resize(1280);
      const before = await see(selector, view);
      const handle = page.locator(`${selector} .side-panel-resize`);
      const b = await handle.boundingBox();
      await drag(handle, b.x + b.width / 2 + 40);
      const after = await see(selector, view);
      assert.equal(before.width - after.width, 40, `${name}: the first drag narrows it by as much as the pointer moved`);
      await resize(1920);
    };

    await page.locator('.person-pill', { hasText: 'Priya Nair' }).first().click();
    await page.locator('aside.person-panel').waitFor();
    const person = await wide('person', 'aside.person-panel', '.side-panel-resize', 64);
    assert.equal(person.main, 320, 'the chat under it keeps a readable width');
    // The handle is still there to narrow it.
    await drag(page.locator('aside.person-panel .side-panel-resize'), 1400);
    const back = await see('aside.person-panel');
    assert.ok(Math.abs(back.width - 520) <= 4, `dragged back to ${back.width}px`);
    await drag(page.locator('aside.person-panel .side-panel-resize'), 0);
    await smaller('person', 'aside.person-panel');
    await page.locator('.person-panel .side-panel-close').click();

    const first = await page.locator('main.chat [data-msg]').first().getAttribute('data-msg');
    const app = await page.evaluateHandle(() => import('/src/app.ts'));
    await inApp(page, '/src/components/chatView.ts', (chat, { app, first }) => {
      chat.openThreadOf(app.selectedProject(), first);
      app.render();
    }, { app, first });
    await page.locator('.thread-panel').waitFor();
    await wide('thread', '.window > .thread-panel', '.side-panel-resize', 64);
    await smaller('thread', '.window > .thread-panel');
    await page.locator('.thread-panel .side-panel-close').click();

    // Use and Memory have a view and a card of their own inside the main view.
    await inApp(page, '/src/app.ts', (app) => app.setView('shipped'));
    await page.locator('.shipped-open').first().click();
    const product = await wide('product', 'main.shipped > .side-panel', '.side-panel-resize', 64, '.shipped-list');
    assert.equal(product.main, 320, 'the list under it keeps a readable width');
    await smaller('product', 'main.shipped > .side-panel', '.shipped-list');
    // Memory is a timeline or a graph, each with its card beside it.
    await inApp(page, '/src/app.ts', (app) => app.setView('memory'));
    const views = [['Timeline', '.mem-timeline .mem-history-select', '.mem-history'], ['Graph', '.mem-plex-leaf', '.mem-plex-viewport']];
    for (const [label, item, view] of views) {
      const name = `memory-${label.toLowerCase()}`;
      await page.locator('.mem-view-switch').getByRole('button', { name: label }).click();
      await page.locator(item).first().click();
      const memory = await wide(name, '.memory .side-panel', '.side-panel-resize', 64, view);
      assert.equal(memory.main, 320, `${name}: what is under it keeps a readable width`);
      await smaller(name, '.memory .side-panel', view);
      await page.locator('.memory .side-panel-close').click();
    }

    await inApp(page, '/src/app.ts', (app) => app.setView('board'));
    await page.locator('main .card:not(.epic-card)').first().click();
    await page.locator('.drawer .task-panel-resize').waitFor();
    // The Board's own rule: a tenth of it stays in reach.
    await wide('task', '.drawer', '.task-panel-resize', 170);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
console.log('ok side panel width');
