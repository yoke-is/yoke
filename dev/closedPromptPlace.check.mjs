// Headless check that a question closing on its own moves nothing below it: the next agent's button
// stays under the pointer, in the chat and the Inbox, at a wide and a narrow window.
//   python3 scripts/check-ui.py -- node dev/closedPromptPlace.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const failures = [];
for (const [name, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const path = name === 'chromium' && process.env.CHROME_PATH;
  const browser = await type.launch({ headless: true, ...(path ? { executablePath: path } : {}) });
  try {
    for (const view of ['chat', 'inbox']) for (const width of [1280, 820]) {
      const where = `${name}, ${view}, ${width}px`;
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?prompt=two&signedin=1&silent=1&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      // The app next reads the agents' screens up to 15 seconds after it opens: read them now.
      await page.evaluate(async () => {
        const { state } = await import('/src/app.ts');
        const { prompts, readPrompts } = await import('/src/agentPrompts.ts');
        const asked = (p) => (prompts.open.get(p.id) ?? []).some((a) => a.id === 'pmock2');
        for (let i = 0; i < 100 && !state.projects.some(asked); i++) {
          for (const p of state.projects) if (state.status.get(p.id)) await readPrompts(p, state.status.get(p.id));
          await new Promise((r) => setTimeout(r, 100));
        }
      });
      await page.locator('.agent-prompt[data-ask="pmock2"]').first().waitFor({ state: 'attached' });
      if (view === 'inbox') {
        await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
        // The section starts closed.
        await page.locator('.inbox-section.hands .needs-toggle').click();
      }
      // The Inbox lists every project's questions: this is about the first project's two.
      const list = view === 'inbox' ? page.locator('.inbox-section.hands .hands-live').first() : page.locator('.thread');
      const first = list.locator('.agent-prompt[data-ask="pmock1"]');
      const next = list.locator('.agent-prompt[data-ask="pmock2"] button').first();
      // The card may be redrawn while scrollIntoViewIfNeeded waits for it to hold still.
      await next.evaluate((el) => el.scrollIntoView({ block: 'nearest' }), null, { timeout: 10_000 });
      await next.hover();
      await page.waitForTimeout(500);
      const box = async (l) => l.evaluate((e) => { const r = e.getBoundingClientRect(); return { y: r.y, height: r.height }; });
      // The card's height with names of many lengths, so a heading that wraps in one state only shows.
      const heights = () => page.evaluate(async (inbox) => {
        const { render, state } = await import('/src/app.ts');
        const { prompts, shownName } = await import('/src/agentPrompts.ts');
        const p = state.projects.find((x) => [...(prompts.open.get(x.id) ?? []), ...(prompts.closed.get(x.id) ?? [])].some((a) => a.id === 'pmock1'));
        const was = p.chief;
        const card = () => document.querySelector(`${inbox ? '.hands-live' : '.thread'} [data-ask="pmock1"]`);
        // The chat may draw a moment after `render` returns.
        const drawn = async () => {
          render();
          const named = () => [' is waiting on you', ' stopped asking.'].some((rest) => card()?.querySelector('h3').textContent === name() + rest);
          for (let i = 0; i < 300 && !named(); i++) await new Promise((r) => setTimeout(r, 10));
          if (!named()) throw new Error(`the card never showed the name ${name()}`);
        };
        const name = () => shownName(p, 'sous');
        const out = {};
        for (let n = 30; n <= 110; n += 2) {
          p.chief = 'Release notes and review '.repeat(5).slice(0, n).trim();
          await drawn();
          out[n] = card().getBoundingClientRect().height;
        }
        p.chief = was;
        await drawn();
        return out;
      }, view === 'inbox');
      const open = await heights();
      assert.ok(new Set(Object.values(open)).size > 1, `${where}: some of the names wrap`);
      const before = { first: await box(first), next: await box(next) };
      assert.ok(before.first.y < before.next.y, `${where}: the question that closes is above the other`);
      const b = await next.boundingBox();
      const at = [b.x + b.width / 2, b.y + b.height / 2];
      // The two reads in a row that must miss a question before it closes.
      await page.evaluate(async () => {
        window.__promptLeaves();
        const { state } = await import('/src/app.ts');
        const { prompts, readPrompts } = await import('/src/agentPrompts.ts');
        const p = state.projects.find((x) => (prompts.open.get(x.id) ?? []).some((a) => a.id === 'pmock1'));
        for (let i = 0; i < 40 && (prompts.open.get(p.id) ?? []).some((a) => a.id === 'pmock1'); i++) {
          await readPrompts(p, state.status.get(p.id));
          await new Promise((r) => setTimeout(r, 50));
        }
      });
      await first.getByText('stopped asking.').waitFor({ timeout: 5000 });
      await page.waitForTimeout(500);
      const after = { first: await box(first), next: await box(next) };
      const closed = await heights();
      const resized = Object.keys(open).filter((n) => Math.abs(open[n] - closed[n]) > 0.5);
      if (resized.length) failures.push(`${where}: the card changes height with a name of ${resized.join(', ')} letters`);
      const moved = after.next.y - before.next.y;
      const under = await page.evaluate(([x, y]) => {
        const el = document.elementFromPoint(x, y)?.closest('button');
        return el ? `${el.closest('[data-ask]')?.dataset.ask}: ${el.textContent}` : null;
      }, at);
      console.log(`${where}: closed card ${before.first.height} -> ${after.first.height} px, next button moved ${moved} px, under the pointer: ${under}`);
      if (Math.abs(moved) > 0.5) failures.push(`${where}: the next button moved ${moved} px`);
      if (under !== 'pmock2: 1. Yes') failures.push(`${where}: under the pointer is ${under}`);
      if (await first.locator('button').count()) failures.push(`${where}: the closed question still has a button`);
      if (await first.locator('.options').isVisible().catch(() => false)) failures.push(`${where}: the closed question still shows its options`);
      if (await first.locator('.source').isVisible()) failures.push(`${where}: the closed question still says to answer it`);
      if (name === 'chromium' && width === 1280) await page.screenshot({ path: `${out}/closed-prompt-${view}-${tag}.png` });
      assert.deepEqual(errors, [], where);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
assert.deepEqual(failures, []);
console.log('ok');
