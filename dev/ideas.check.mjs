// python3 scripts/check-ui.py --timeout 400 -- node dev/ideas.check.mjs OUT_DIR
// Ideas under Discuss, in Chromium and WebKit: the empty state, adding an idea, posting in its
// Discussion and adding a sketch, all there after a reload; a half-written message and a drawing not
// added yet kept over Chat and Sketch; a post's pill in the chat opening the idea again; Set aside and its Undo; and a narrow window.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const url = process.env.YOKE_MOCK_URL;

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/beads\.local\.json.*access control/.test(e.message)) errors.push(e.message); });
    const load = async (query = '') => {
      await page.goto(`${url}?silent=1&update=none${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    };
    const shot = (what) => page.screenshot({ path: `${out}/ideas-${name}-${what}.png` });
    const seg = page.locator('.discuss-views');
    const tab = (word) => seg.getByRole('button', { name: word, exact: true });
    const pressed = () => seg.locator('button').evaluateAll((all) => all.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent));
    const box = page.locator('.idea-board .discussion-box textarea');
    const draw = async () => {
      const canvas = page.locator('.idea-board .canvas-host canvas.interactive');
      await canvas.waitFor({ timeout: 30_000 });
      const at = await canvas.boundingBox();
      await page.locator('.idea-board [data-testid="toolbar-rectangle"]').first().click({ force: true });
      await page.mouse.move(at.x + 200, at.y + 200);
      await page.mouse.down();
      await page.mouse.move(at.x + 340, at.y + 300, { steps: 8 });
      await page.mouse.up();
    };

    await load();
    await page.locator('.view-toggle button', { hasText: 'Discuss' }).click();
    await tab('Ideas').click();
    await page.getByRole('heading', { name: 'No ideas yet' }).waitFor();
    assert.deepEqual(await page.locator('.view-toggle button .view-word').allTextContents(), ['Discuss', 'Build', 'Ship', 'Use']);
    assert.equal(await page.locator('.view-toggle button[aria-pressed="true"]').textContent(), 'Discuss');
    assert.deepEqual(await seg.locator('button').allTextContents(), ['Chat', 'Sketch', 'Ideas']);
    assert.deepEqual(await pressed(), ['Ideas']);
    await shot('empty');

    await page.locator('.idea-empty').getByRole('button', { name: 'New idea' }).click();
    const title = page.getByLabel('Idea', { exact: true });
    await title.pressSequentially('Video calls');
    // A redraw of the window leaves the words and the caret where they are.
    await page.evaluate(async () => { (await import('/src/app.ts')).render(); await new Promise((r) => setTimeout(r, 200)); });
    await page.keyboard.type(' inside a project');
    assert.equal(await title.inputValue(), 'Video calls inside a project');
    await page.getByLabel('More about it').fill('A call should live beside the work.');
    await shot('new');
    await page.getByRole('button', { name: 'Add idea' }).click();
    await page.locator('.idea-open h2', { hasText: 'Video calls inside a project' }).waitFor();
    await page.locator('.idea-board .desc', { hasText: 'A call should live beside the work.' }).waitFor();

    await box.fill('Small group calls first.');
    await page.locator('.idea-board .discussion-box button.post').click();
    await page.locator('.idea-board .discussion-line', { hasText: 'Small group calls first.' }).locator('.msg-pill').waitFor();
    await page.getByRole('button', { name: 'Add a sketch' }).click();
    await draw();
    await page.getByRole('button', { name: 'Add to idea' }).click();
    await page.locator('.canvas-status', { hasText: 'Saved in the project folder.' }).waitFor();
    assert.deepEqual(await page.locator('.idea-board .canvas-tools > button:visible').allTextContents(), [], "an idea's sketch has no Share or Send to agents");
    await page.locator('.idea-board .canvas-panel button.close').click();
    await page.locator('.idea-board .canvas-thumb').waitFor();

    await load();
    await page.locator('.idea-open h2', { hasText: 'Video calls inside a project' }).waitFor();
    await page.locator('.idea-board .discussion-line', { hasText: 'Small group calls first.' }).waitFor();
    await page.locator('.idea-board .canvas-thumb img').waitFor();
    assert.equal(await page.locator('.idea-board .task-section h3', { hasText: 'Sketches' }).textContent(), 'Sketches (1)');
    assert.equal(await page.locator('.idea-board .card-discussion h3').textContent(), 'Discussion (1)');
    assert.deepEqual(await pressed(), ['Ideas']);
    await shot('reloaded');

    // In the chat the post names an idea, before and after a reload that never showed Ideas.
    const post = page.locator('.msg.me, .msg', { hasText: 'Small group calls first.' }).first();
    for (const again of [false, true]) {
      await tab('Chat').click();
      if (again) await load();
      const pill = post.locator('[data-idea-pill]');
      await pill.waitFor();
      assert.equal(await pill.textContent(), 'idea-i1');
      assert.equal(await post.getByText('task-i1').count(), 0);
      if (again) await shot('named-in-chat');
      await pill.locator('button').click();
      await page.locator('.idea-open h2', { hasText: 'Video calls inside a project' }).waitFor();
      assert.deepEqual(await pressed(), ['Ideas']);
      await page.locator('.idea-board .discussion-line', { hasText: 'Small group calls first.' }).waitFor();
    }

    // Half a message, and a drawing not added yet, are there after Chat and Sketch.
    await box.fill('Half a thought');
    await page.getByRole('button', { name: 'Add a sketch' }).click();
    await draw();
    const add = page.getByRole('button', { name: 'Add to idea' });
    await page.waitForFunction(() => !document.querySelector('.idea-board .add-canvas').disabled);
    await tab('Chat').click();
    await page.locator('.composer-wrap .vc-text').first().waitFor();
    assert.deepEqual(await pressed(), ['Chat']);
    await tab('Sketch').click();
    const sketch = page.locator('.inline-sketch');
    await sketch.locator('canvas').first().waitFor();
    await sketch.getByLabel('Note').fill('Bigger button');
    await tab('Ideas').click();
    assert.deepEqual(await pressed(), ['Ideas']);
    assert.equal(await add.isDisabled(), false, 'the drawing is still there to add');
    await tab('Sketch').click();
    assert.equal(await sketch.getByLabel('Note').inputValue(), 'Bigger button');
    assert.deepEqual(await pressed(), ['Sketch']);
    await tab('Ideas').click();
    await add.click();
    await page.locator('.canvas-status', { hasText: 'Saved in the project folder.' }).waitFor();
    await page.locator('.idea-board .canvas-panel button.close').click();
    await page.locator('.idea-board .canvas-thumb').nth(1).waitFor();
    assert.equal(await box.inputValue(), 'Half a thought');

    await page.getByRole('button', { name: 'Set aside' }).click();
    await page.getByRole('button', { name: 'Reopen' }).waitFor();
    assert.match(await page.locator('.idea-list h3').first().textContent(), /^Set aside\s+1$/);
    await page.locator('.idea-said').getByRole('button', { name: 'Undo' }).click();
    await page.getByRole('button', { name: 'Set aside' }).waitFor();

    // The sample ideas, against the approved picture, then narrow: the list, then the idea with a way back.
    await page.evaluate(() => { localStorage.removeItem('yoke-mock-ideas'); localStorage.removeItem('yoke.idea:' + Object.keys(localStorage).find((k) => k.startsWith('yoke.idea:'))?.slice(10)); });
    await load('&ideas');
    await page.locator('.idea-row').nth(2).waitFor();
    await page.locator('.idea-board .discussion-line', { hasText: 'Recording can wait.' }).waitFor();
    assert.deepEqual((await page.locator('.idea-list h3').allTextContents()).map((t) => t.replace(/\s+/g, ' ')), ['Being discussed 1', 'New 1', 'Set aside 1']);
    const style = (sel, prop) => page.locator(sel).first().evaluate((el, prop) => getComputedStyle(el)[prop], prop);
    assert.equal(await style('.idea-row-title', 'fontWeight'), '600');
    assert.equal(await style('.idea-list', 'backgroundColor'), 'rgb(250, 250, 248)');
    assert.equal(await style('.idea-list', 'borderRightWidth'), '1px');
    assert.equal(await style('.idea-row[aria-current]', 'backgroundColor'), 'rgb(227, 225, 218)');
    assert.equal(await style('.idea-open h2', 'fontSize'), '20px');
    await shot('list');
    await page.setViewportSize({ width: 700, height: 800 });
    const page_ = page.locator('.idea-page-side');
    await page.locator('.idea-list').waitFor();
    assert.equal(await page_.isVisible(), false, 'a narrow window shows the list alone');
    await shot('narrow-list');
    await page.locator('.idea-row', { hasText: 'A weekly reel' }).click();
    await page.locator('.idea-open h2', { hasText: 'A weekly reel of what shipped' }).waitFor();
    assert.equal(await page.locator('.idea-list').isVisible(), false);
    const wide = await page.evaluate(() => { const m = document.querySelector('main.ideas'); return m.scrollWidth - m.clientWidth; });
    assert.ok(wide <= 0, `${wide}px wider than its window`);
    await shot('narrow-open');
    await page.getByRole('button', { name: '‹ Ideas' }).click();
    await page.locator('.idea-list').waitFor();
    assert.deepEqual(errors, []);
    console.log(`${name}: an idea, its message and its sketch are kept over a reload, and drafts over Chat and Sketch`);
  } finally {
    await browser.close();
  }
}
console.log('Screenshots:', out);
