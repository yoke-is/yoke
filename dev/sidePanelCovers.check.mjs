// Headless check: an agent's side panel, and the agents' chat log, at the width they open with lie over
// nothing in Chat, Board, Ship, Use and Library, down to the smallest window (760px). It looks for text
// and controls of the view that are drawn under the panel. A panel dragged wider covers the view on
// purpose (dev/sidePanelWidth.check.mjs).
//   python3 scripts/check-ui.py --timeout 300 -- node dev/sidePanelCovers.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

/** What of the view and the bar above it is under the side panel, and how the window is shared out. */
const covered = () => {
  const panel = document.querySelector('.window > .side-panel'), main = document.querySelector('.window > main');
  const p = panel.getBoundingClientRect(), under = new Set();
  const look = (el, r) => {
    let [left, right, top, bottom] = [Math.max(r.left, p.left), Math.min(r.right, p.right), Math.max(r.top, p.top), Math.min(r.bottom, p.bottom)];
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      if (getComputedStyle(a).overflow === 'visible') continue;
      const c = a.getBoundingClientRect();
      [left, right, top, bottom] = [Math.max(left, c.left), Math.min(right, c.right), Math.max(top, c.top), Math.min(bottom, c.bottom)];
    }
    if (right - left < 1 || bottom - top < 1) return;
    if (panel.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) under.add(`${el.tagName} "${(el.innerText ?? '').trim().slice(0, 30)}" by ${Math.round(right - left)}px`);
  };
  for (const el of document.querySelectorAll('.window > main *, .window > .app-bar *')) {
    if (el.matches('button, a, input, textarea, select, [role=button]')) look(el, el.getBoundingClientRect());
    for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) {
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) look(el, r);
    }
  }
  return { view: Math.round(p.left - main.getBoundingClientRect().left), panel: Math.round(p.width), inWindow: p.right <= innerWidth + 1, under: [...under] };
};

const failed = [];
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?demochannels&agentactivity&agentchats&media&code&asks&signedin=1&relay=up&members=3&library=demo&silent&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const measure = async (name, view) => {
      for (const width of [1280, 1000, 968, 860, 760]) {
        await page.setViewportSize({ width, height: 800 });
        await page.waitForFunction((w) => innerWidth === w, width);
        await page.waitForTimeout(150);
        const at = await page.evaluate(covered);
        console.log(engine.name(), name, view, width, JSON.stringify({ ...at, under: at.under.length }), at.under.slice(0, 3).join('; '));
        if (width === 760 || width === 1280) await page.screenshot({ path: `${out}/${engine.name()}-${name}-${view}-${width}${tag}.png` });
        if (at.under.length || !at.inWindow || at.panel < 280 || at.view < 320) failed.push(`${engine.name()} ${name} ${view} ${width}`);
      }
    };
    await page.evaluate(async () => {
      const [{ openAgentPanel }, { selectedProject, render }] = await Promise.all([import('/src/components/agentPanel.ts'), import('/src/app.ts')]);
      openAgentPanel(selectedProject(), 'app');
      render();
    });
    await page.locator('.window > .side-panel[data-panel="agent"]').waitFor();
    for (const view of ['chat', 'board', 'deploy', 'shipped', 'library']) {
      await page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), view);
      await page.waitForTimeout(400);
      await measure('agent', view);
    }
    await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    await page.locator('.side-panel[data-panel="agent"]').getByRole('button', { name: 'Agent-to-agent chat log' }).click();
    await page.locator('.window > .side-panel[data-panel="agent-chat-log"]').waitFor();
    await measure('log', 'chat');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
assert.deepEqual(failed, [], 'the panel covers nothing, stays in the window, and leaves the view 320px');
console.log('ok: side panels cover nothing at the width they open with');
