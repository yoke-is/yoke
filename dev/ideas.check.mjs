// python3 scripts/check-ui.py --timeout 400 -- node dev/ideas.check.mjs OUT_DIR
// Ideas under Discuss, in Chromium and WebKit: the empty state, adding an idea, posting in its
// Discussion and adding a sketch, all there after a reload; a half-written message and a drawing not
// added yet kept over Chat and Sketch; Set aside and its Undo; a narrow window; and a message box that
// hears only while it can be seen. The mic is the mock's (dev/voice-events.json); nothing records.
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
    const box = page.locator('.idea-board .task-compose .vc-text');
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
    await page.locator('.idea-board .task-compose .vc-send').click();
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
    assert.deepEqual(await pressed(), ['Ideas']);
    await shot('reloaded');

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
    // Sketch opens over the whole window, these tabs included, so it is collapsed to reach them.
    const collapse = () => sketch.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
    await collapse();
    await tab('Ideas').click();
    assert.deepEqual(await pressed(), ['Ideas']);
    assert.equal(await add.isDisabled(), false, 'the drawing is still there to add');
    await tab('Sketch').click();
    assert.equal(await sketch.getByLabel('Note').inputValue(), 'Bigger button');
    assert.deepEqual(await pressed(), ['Sketch']);
    await collapse();
    await tab('Ideas').click();
    await add.click();
    await page.locator('.canvas-status', { hasText: 'Saved in the project folder.' }).waitFor();
    await page.locator('.idea-board .canvas-panel button.close').click();
    await page.locator('.idea-board .canvas-thumb').nth(1).waitFor();
    assert.equal(await box.evaluate((b) => b.value), 'Half a thought');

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
    assert.equal(await style('.idea-row[aria-current]', 'backgroundColor'), 'rgb(226, 224, 218)');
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

    // The idea's words and its discussion are one scroll: the message box stays at the foot of the page, in view.
    await page.setViewportSize({ width: 1280, height: 640 });
    const foot = await page.evaluate(() => {
      const at = (sel) => document.querySelector('.idea-board ' + sel).getBoundingClientRect();
      return { box: at('.task-compose').bottom, list: at('.task-scroll').bottom, top: at('.task-compose').top, page: at('.drawer').bottom, window: innerHeight, scrolls: getComputedStyle(document.querySelector('.idea-board .task-scroll')).overflowY };
    });
    assert.ok(foot.box <= foot.window && Math.abs(foot.box - foot.page) <= 1 && foot.list <= foot.top + 1, JSON.stringify(foot));
    assert.equal(foot.scrolls, 'auto');
    // Too short for all of it, it opens at the newest message, with a way back to the idea's words.
    await page.setViewportSize({ width: 1280, height: 420 });
    await page.locator('.idea-row', { hasText: 'Video calls inside a project' }).click();
    await page.locator('.idea-board .discussion-line', { hasText: 'Recording can wait.' }).waitFor();
    const left = () => page.locator('.idea-board .task-scroll').evaluate((el) => [el.scrollTop, el.scrollHeight - el.clientHeight - el.scrollTop]);
    const places = page.locator('.idea-board .task-places');
    await places.waitFor();
    assert.ok((await left())[0] > 0 && (await left())[1] <= 1, `at the newest message: ${await left()}`);
    await shot('short');
    await places.getByRole('button', { name: 'Details' }).click();
    assert.equal((await left())[0], 0);
    await page.locator('.idea-row', { hasText: 'A weekly reel' }).click();
    await page.locator('.idea-open h2', { hasText: 'A weekly reel of what shipped' }).waitFor();

    // In Speak, the box hears once it is used, and only while it can be seen.
    await page.setViewportSize({ width: 700, height: 800 });
    await page.evaluate(() => localStorage.setItem('yoke.voice.mode', 'speak'));
    await load('&ideas&voice=1');
    await page.evaluate(() => {
      const ipc = window.__TAURI_INTERNALS__, invoke = ipc.invoke.bind(ipc);
      window.__mic = false;
      ipc.invoke = (cmd, ...rest) => {
        if (cmd === 'voice_start') window.__mic = true;
        if (cmd === 'voice_stop') window.__mic = false;
        return invoke(cmd, ...rest);
      };
    });
    const mic = (on) => page.waitForFunction((on) => window.__mic === on, on, { timeout: 20_000 });
    const hears = () => page.locator('.idea-board .task-compose .vc-listen').evaluate((el) => !/Paused/.test(el.textContent));
    const weekly = page.locator('.idea-row', { hasText: 'A weekly reel' });
    if (await weekly.isVisible()) await weekly.click();
    await page.locator('.idea-board .task-compose .vc-row button', { hasText: /^Speak$/ }).click();
    await mic(true);
    assert.equal(await hears(), true);
    await page.getByRole('button', { name: '‹ Ideas' }).click();
    await mic(false);
    await weekly.click();
    await mic(true);
    assert.equal(await hears(), true, 'back on the idea, its box hears again');
    // Build has no message box of its own to take the mic.
    await page.locator('.view-toggle button', { hasText: 'Build' }).click();
    await page.locator('main.board').waitFor();
    await mic(false);
    await page.evaluate(() => localStorage.removeItem('yoke.voice.mode'));
    assert.deepEqual(errors, []);
    console.log(`${name}: an idea, its message and its sketch are kept over a reload, and drafts over Chat and Sketch`);
  } finally {
    await browser.close();
  }
}
console.log('Screenshots:', out);
