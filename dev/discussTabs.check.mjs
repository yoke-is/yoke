// Headless check: the header's Discuss | Build | Ship | Use tabs stay in the bar's middle with the open
// one amber, in Chromium and WebKit, and Discuss's Chat | Sketch opens the drawing canvas over the
// whole window and, once it is collapsed, goes back to the chat with the drawing kept.
//   python3 scripts/check-ui.py -- node dev/discussTabs.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const AMBER = 'rgb(255, 178, 0)';
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/beads\.local\.json.*access control/.test(e.message)) errors.push(e.message); });
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&relay=up&members=7`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.bar-end .member-avatar').first().waitFor();
    // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
    await page.evaluate(async () => { window.__app = (await import('/src/app.ts')).state; });
    const bar = () => page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const [all, tabs, people] = ['.app-bar', '.view-toggle', '.bar-end .member-avatars'].map(box);
      return {
        off: Math.abs((tabs.left + tabs.right) / 2 - (all.left + all.right) / 2),
        peopleRight: people.left >= tabs.right,
        tabs: [...document.querySelectorAll('.view-toggle button')].map((b) => [b.querySelector('.view-word').textContent, getComputedStyle(b).backgroundColor === 'rgb(255, 178, 0)']),
      };
    });
    for (const [tab, view] of [['Build', 'board'], ['Ship', 'deploy'], ['Use', 'shipped'], ['Discuss', 'chat']]) {
      await page.locator('.view-toggle button', { hasText: tab }).click();
      await page.waitForFunction((v) => window.__app.view === v, view);
      for (const width of [1100, 1280, 1600]) {
        await page.setViewportSize({ width, height: 800 });
        const at = `${name}, ${tab}, ${width}px`;
        const seen = await bar();
        assert.ok(seen.off <= 1, `${at}: the tabs are ${seen.off}px off the bar's middle`);
        assert.ok(seen.peopleRight, `${at}: the people aren't right of the tabs`);
        assert.deepEqual(seen.tabs, ['Discuss', 'Build', 'Ship', 'Use'].map((t) => [t, t === tab]), `${at}: only the open tab is ${AMBER}`);
      }
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.screenshot({ path: `${out}/tabs-${name}-${tab.toLowerCase()}.png` });
      if (tab === 'Build') assert.equal(await page.locator('.build-bar .sub-seg').count(), 0, 'Build is the board alone');
    }

    const seg = page.locator('.discuss-views');
    const pressed = () => seg.locator('button').evaluateAll((all) => all.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent));
    assert.deepEqual(await pressed(), ['Chat']);
    await seg.getByRole('button', { name: 'Sketch' }).click();
    const sketch = page.locator('.inline-sketch');
    await sketch.locator('canvas').first().waitFor();
    assert.deepEqual(await pressed(), ['Sketch']);
    await sketch.getByLabel('Note').fill('Bigger button');
    await page.screenshot({ path: `${out}/sketch-${name}.png` });
    // Sketch opens over the whole window, these tabs included, so it is collapsed to reach them.
    assert.ok(await sketch.evaluate((el) => el.classList.contains('expanded')), 'Sketch opens over the whole window');
    await sketch.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
    await seg.getByRole('button', { name: 'Chat' }).click();
    await sketch.waitFor({ state: 'detached' });
    assert.deepEqual(await pressed(), ['Chat']);
    await page.locator('.composer-wrap .vc-text').first().waitFor();
    await seg.getByRole('button', { name: 'Sketch' }).click();
    assert.equal(await sketch.getByLabel('Note').inputValue(), 'Bigger button', 'the sketch is kept while Chat is open');
    assert.deepEqual(errors, []);
    console.log(`${name}: tabs centred, the open one amber, and Sketch keeps its drawing`);
  } finally {
    await browser.close();
  }
}
