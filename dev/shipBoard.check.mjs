// Headless check: Ship's Board of pull requests, in Chromium and WebKit: its columns, folds, task
// panel, repositories, Stop, a failed read, 300 open pull requests, and a scroll a redraw can't break.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/shipBoard.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
await mkdir(out, { recursive: true });
const FAILED = "Couldn't read pull requests from GitHub";

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  const at = (what) => `${engine.name()}: ${what}`;
  const open = async (how, { width = 1280, height = 800, wait = '.ship-task', ...options } = {}) => {
    const context = await browser.newContext({ viewport: { width, height }, ...options });
    const page = await context.newPage();
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none${how ? `&shipboard=${how}` : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => (await import('/src/app.ts')).setView('deploy'));
    await page.locator(wait).first().waitFor();
    return page;
  };
  const shot = (page, name) => page.locator('.ship-board').screenshot({ path: `${out}/${tag}-${engine.name()}-${name}.png` });
  const words = (page, selector) => page.locator(selector).allInnerTexts();
  const flat = (list) => list.map((t) => t.replace(/\s+/g, ' ').trim());
  try {
    // One repository: three columns, each pull request over its tasks.
    let page = await open('');
    await page.locator('.ship-task').first().waitFor();
    assert.deepEqual(flat(await words(page, '.ship-column h3')), ['Open pull request 2 PRs, 3 tasks', 'Merged pull request 2 PRs, 2 tasks', 'Delivered to production 1 PR, 1 task']);
    assert.deepEqual(flat(await words(page, '.ship-lines p')), ['Not in release v1.8.0', 'In release v1.8.0']);
    assert.equal(flat(await words(page, '.ship-about'))[0], 'acme/notes · Read from GitHub 1 minute ago');
    const status = async (pr) => flat(await words(page, `[data-pr="${pr}"] .ship-task-status`));
    assert.deepEqual(await status(409), ['In progress · 1 of its 2 PRs is merged']);
    assert.deepEqual(await status(401), ['Done', 'In progress · its other PR is open']);
    assert.deepEqual(flat(await words(page, '.ship-draft')), ['Draft']);
    // The measures the mockup gives.
    const style = await page.evaluate(() => {
      const of = (s, ...props) => { const c = getComputedStyle(document.querySelector(s)); return props.map((p) => c[p]); };
      return {
        columns: [...document.querySelectorAll('.ship-column')].map((c) => Math.round(c.getBoundingClientRect().width)),
        rule: of('.ship-column + .ship-column', 'borderLeftWidth', 'borderLeftStyle'),
        heading: of('.ship-column h3', 'fontSize', 'fontWeight'), count: of('.ship-column h3 span', 'fontWeight'),
        line: of('.ship-lines p', 'fontSize'), pill: of('.ship-pr .pr-pill', 'fontWeight', 'borderTopWidth'),
        state: of('.ship-pr .pr-state', 'display'), title: of('.ship-task-title', 'fontWeight'), card: of('.ship-task', 'backgroundColor'),
      };
    });
    assert.ok(Math.max(...style.columns) - Math.min(...style.columns) <= 1, at(`columns are ${style.columns}`));
    assert.deepEqual({ ...style, columns: null }, {
      columns: null, rule: ['1px', 'solid'], heading: ['13px', '600'], count: ['400'], line: ['12px'], pill: ['600', '1px'],
      state: ['none'], title: ['600'], card: ['rgb(255, 255, 255)'],
    });
    await shot(page, 'board');

    // Folding, and what a reload keeps of it.
    const arrow = page.getByRole('button', { name: 'Tasks of PR #412' });
    assert.equal(await arrow.getAttribute('aria-expanded'), 'true');
    // From the keyboard: WebKit gives a clicked button no focus.
    await arrow.focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('[data-pr="412"] .ship-task').count(), 0);
    assert.equal(flat(await words(page, '[data-pr="412"] .ship-pr-count'))[0], '2 tasks');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Tasks of PR #412', at('the arrow keeps focus'));
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.ship-task').first().waitFor();
    assert.equal(await page.locator('[data-pr="412"] .ship-task').count(), 0, at('a fold is remembered'));
    await page.getByRole('button', { name: 'Collapse all' }).click();
    assert.equal(await page.locator('.ship-task').count(), 0);
    await shot(page, 'folded');
    await page.getByRole('button', { name: 'Expand all' }).click();
    assert.equal(await page.locator('.ship-task').count(), 6);

    // A task opens in its panel over the board, and closing it goes back to the card.
    await page.locator('[data-pr="412"] .ship-task-title').first().click();
    const panel = page.locator('.task-panel');
    await panel.locator('.drawer[data-card="yoke-7k2.6"]').waitFor();
    assert.equal(await page.locator('.ship-board').count(), 1);
    await page.screenshot({ path: `${out}/${tag}-${engine.name()}-task.png` });
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Scale the countdown with transcript confidence', at('focus goes back to the card'));

    // Deploys keeps today's page, and the choice is remembered.
    await page.getByRole('button', { name: 'Deploys', exact: true }).click();
    await page.locator('.deploy-refresh').waitFor();
    assert.equal(await page.locator('.ship-board').count(), 0);
    await page.screenshot({ path: `${out}/${tag}-${engine.name()}-deploys.png` });
    for (const width of [1280, 900, 760]) {
      await page.setViewportSize({ width, height: 800 });
      const fit = await page.evaluate(() => {
        const [deploys, bar] = [document.querySelector('.deploy-view'), document.querySelector('.deploy-view > .ship-bar')].map((e) => e.getBoundingClientRect());
        const view = document.querySelector('.deploy-view');
        return { over: view.scrollWidth - view.clientWidth, left: bar.left - deploys.left, short: view.clientWidth - bar.width };
      });
      assert.deepEqual(fit, { over: 0, left: 0, short: 0 }, at(`Deploys' bar spans the page at ${width}px`));
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('button', { name: 'Board', exact: true }).click();
    await page.locator('.ship-pr').first().waitFor();

    // A read that fails keeps the last answer and says so; Try again reads once more.
    await page.evaluate(() => { window.__shipFails = true; });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await page.getByRole('alert').getByText(`${FAILED}. This is the last answer.`).waitFor();
    assert.equal(await page.locator('.ship-pr').count(), 5);
    await shot(page, 'failed-again');
    await page.evaluate(() => { window.__shipFails = false; });
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.locator('.ship-notice').waitFor({ state: 'detached' });

    // Stop ends the read that is out without calling it failed; Resume makes it again.
    await page.evaluate(() => { window.__shipHold = new Promise((go) => { window.__shipGo = go; }); });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await page.evaluate(async () => { await (await import('/src/stop.ts')).stopAll('button'); window.__shipGo(); });
    // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
    await page.evaluate(async () => { window.__stop = (await import('/src/stop.ts')).stop; });
    await page.waitForFunction(() => window.__stop.state?.stopped);
    await page.waitForFunction(() => document.querySelector('.ship-refresh')?.textContent === 'Refresh' && document.querySelector('.ship-refresh').disabled);
    assert.equal(await page.locator('.ship-notice').count(), 0, at('Stop is not a failed read'));
    assert.equal(await page.locator('.ship-pr').count(), 5);
    const reads = await page.evaluate(() => window.__shipReads);
    await page.locator('.stop-bar, [class*="stop"]').getByRole('button', { name: 'Resume', exact: true }).first().click();
    await page.waitForFunction((n) => window.__shipReads === n + 1, reads);
    await page.context().close();

    // Several repositories with a match, several without one, and none.
    page = await open('other');
    assert.equal(flat(await words(page, '.ship-about'))[0], 'acme/notes · Read from GitHub 1 minute ago · Not shown: acme/site');
    await shot(page, 'other');
    await page.context().close();
    for (const [how, said] of [
      ['several', "This folder has several repositories and Yoke can't tell which to show acme/notes acme/site"],
      ['none', "No GitHub repository in this project's folder"], ['empty', 'No pull requests yet'], ['failed', `${FAILED} Try again`],
    ]) {
      page = await open(how, { wait: '.ship-message' });
      await page.locator('.ship-message', { hasNotText: 'Reading' }).waitFor();
      assert.deepEqual(flat(await words(page, '.ship-message')), [said], at(how));
      assert.equal(await page.locator('.ship-column').count(), 0, at(`${how} shows no columns`));
      const gap = await page.evaluate(() => { const r = document.querySelector('.ship-refresh'); return r && document.querySelector('.ship-bar').getBoundingClientRect().right - r.getBoundingClientRect().right; });
      assert.ok(gap === null || gap < 40, at(`${how}: Refresh is at the right, not ${gap}px from it`));
      await shot(page, how);
      await page.context().close();
    }

    // What shipped can't be told, or can't be told of one merged pull request.
    page = await open('ask');
    assert.deepEqual(flat(await words(page, '.ship-lines p')), ["Can't tell what's in production"]);
    await page.context().close();
    page = await open('cut');
    assert.equal(await page.locator('[data-column="merged"] [data-pr="390"]').count(), 1);
    assert.equal(flat(await words(page, '[data-pr="390"] .ship-pr-note'))[0], "Can't tell if it's in release v1.8.0: there are too many commits since then to check them all");
    await shot(page, 'cut');
    await page.context().close();

    // 300 open: 50 drawn, and a redraw in the middle of a smooth scroll doesn't stop it.
    page = await open('many');
    assert.equal(flat(await words(page, '.ship-column h3'))[0], 'Open pull request 300 PRs, 1 task');
    const list = page.locator('.ship-cards[data-column="open"]');
    assert.equal(await list.locator('.ship-pr').count(), 50);
    const moved = await list.evaluate(async (el) => {
      const { render } = await import('/src/app.ts');
      const seen = [];
      let on = true;
      const watch = () => { seen.push(document.querySelector('.ship-cards[data-column="open"]').scrollTop); if (on) requestAnimationFrame(watch); };
      requestAnimationFrame(watch);
      el.scrollBy({ top: 900, behavior: 'smooth' });
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 40));
        // A fold redraws the board's body too, not only the window round it.
        if (i === 2) document.querySelector('[data-pr="401"] .ship-fold').click();
        render();
      }
      await new Promise((r) => setTimeout(r, 1500));
      on = false;
      return { end: el.scrollTop, back: seen.some((y, i) => i > 0 && y < seen[i - 1] - 1), between: seen.filter((y) => y > 0 && y < 899).length };
    });
    assert.deepEqual([Math.round(moved.end), moved.back], [900, false], at(JSON.stringify(moved)));
    assert.ok(moved.between > 0, at('the scroll was smooth'));
    await list.getByRole('button', { name: 'Show more (250 left)' }).click();
    assert.equal(await list.locator('.ship-pr').count(), 100);
    await shot(page, 'many');
    await page.context().close();

    // No column is wider inside than out, whatever a title holds; at phone width they stack.
    for (const colorScheme of ['light', 'dark']) for (const width of [1280, 900, 700]) {
      page = await open('long', { width, colorScheme });
      await page.locator('.ship-task').first().waitFor();
      const boxes = await page.evaluate(() => {
        for (const t of document.querySelectorAll('.ship-task-title, .ship-task-status')) t.append(` ${'a_slow_sign_in_check'.repeat(9)}`);
        const main = document.querySelector('.ship-board');
        return [...document.querySelectorAll('.ship-cards')].map((c) => {
          c.scrollLeft = 50;
          const right = c.getBoundingClientRect().right;
          return {
            inside: c.scrollWidth, outside: c.clientWidth, moved: c.scrollLeft, top: c.parentElement.getBoundingClientRect().top,
            cut: [...c.querySelectorAll('.ship-pr-title, .ship-task, .ship-task-title')].filter((w) => w.scrollWidth > w.clientWidth + 1 || w.getBoundingClientRect().right > right + 1).length,
            page: main.scrollWidth - main.clientWidth,
          };
        });
      });
      assert.equal(boxes.length, 3);
      for (const b of boxes) assert.ok(b.inside <= b.outside && b.moved === 0 && b.cut === 0 && b.page <= 0, at(`${width}px ${colorScheme}: ${JSON.stringify(b)}`));
      assert.equal(boxes[0].top === boxes[1].top, width > 720, at(`${width}px: columns beside each other only when wide`));
      await shot(page, `long-${colorScheme}-${width}`);
      await page.context().close();
    }
    console.log(at('passed'));
  } finally { await browser.close(); }
}
