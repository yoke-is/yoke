// Headless check: a card in the right-hand panel (a person, a thread, a task) can be dragged almost
// to the far side of the window, the chat under it is covered, not crushed, and its handle still
// narrows it again. A width picked in a big window still leaves some of the view in a small one.
//   python3 scripts/check-ui.py --timeout 240 -- node dev/sidePanelWidth.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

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
    const see = (selector) => page.evaluate((s) => {
      const main = document.querySelector('.window > main').getBoundingClientRect();
      const el = document.querySelector(s), r = el.getBoundingClientRect();
      const over = [];
      for (let x = r.left + 6; x < Math.min(r.right, main.right); x += 12) for (let y = r.top + 6; y < r.bottom; y += 12) {
        const at = document.elementFromPoint(x, y);
        if (at && !el.contains(at)) over.push(at.className);
      }
      return { showing: Math.round(r.left - main.left), main: Math.round(main.width), width: Math.round(r.width), inWindow: r.right <= innerWidth + 1, over: [...new Set(over)] };
    }, selector);
    const wide = async (name, selector, handle, most) => {
      await drag(page.locator(`${selector} ${handle}`), 0);
      await page.mouse.move(5, 5);
      const at = await see(selector);
      console.log(engine.name(), name, JSON.stringify(at));
      if (engine === chromium) await page.screenshot({ path: `${out}/${name}${tag}.png` });
      assert.ok(at.showing <= most && at.showing > 0, `${name}: ${at.showing}px of the view shows beside it; want 1 to ${most}`);
      assert.ok(at.inWindow, `${name}: it stays inside the window`);
      assert.deepEqual(at.over, [], `${name}: nothing of the view is drawn over it`);
      return at;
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
    for (const width of [1280, 760]) {
      await page.setViewportSize({ width, height: 900 });
      const small = await see('aside.person-panel');
      assert.equal(small.showing, 64, `in a ${width}px window the same panel leaves some of the chat`);
      assert.deepEqual(small.over, []);
      if (engine === chromium) await page.screenshot({ path: `${out}/person-${width}${tag}.png` });
    }
    await page.setViewportSize({ width: 1920, height: 900 });
    await page.locator('.person-panel .side-panel-close').click();

    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      const id = document.querySelector('main.chat [data-msg]').getAttribute('data-msg');
      (await import('/src/components/chatView.ts')).openThreadOf(app.selectedProject(), id);
      app.render();
    });
    await page.locator('.thread-panel').waitFor();
    await wide('thread', '.window > .thread-panel', '.side-panel-resize', 64);
    await page.locator('.thread-panel .side-panel-close').click();

    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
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
