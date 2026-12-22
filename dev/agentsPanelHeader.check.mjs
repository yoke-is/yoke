// Headless check of the agents panel's header: it reads collapse, the heading, the agent-to-agent
// chat log (with no count of what's new), Add agents for whoever may add them, then the total of
// the agents listed, which matches the rows' own marks. Collapse folds the panel away for this
// window, a reload keeps it folded, and the app bar's button opens it again. The Concierge's live
// view shows the host's autonomy, which opens Settings → Autonomy.
//   python3 scripts/check-ui.py -- node dev/agentsPanelHeader.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const open = async (query) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('aside.panel li.agent').first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(600);
    return { page, context, errors };
  };
  const header = (page) => page.locator('aside.panel > .panel-head').evaluate((head) => [...head.children].map((c) => c.getAttribute('aria-label') ?? c.tagName));
  // Every agent row the panel lists, by its mark: what the header's total counts.
  const rowMarks = (page) => page.locator('aside.panel').evaluate((panel) => {
    const n = {};
    for (const li of panel.querySelectorAll('li.agent')) {
      if (li.classList.contains('remote-mac')) continue;
      const m = [...li.classList].find((c) => c.startsWith('mark-'));
      if (m) n[m.slice(5)] = (n[m.slice(5)] ?? 0) + 1;
    }
    return n;
  });
  const total = (page) => page.locator('aside.panel > .panel-head > .agent-counts > .agent-count').evaluateAll((els) =>
    Object.fromEntries(els.map((c) => [c.className.replace('agent-count count-', ''), Number(c.textContent)]).filter(([, n]) => n > 0)));

  // The host.
  const host = await open('?update=none');
  const order = await header(host.page);
  console.log('host header:', order);
  assert.deepEqual(order.slice(0, 4), ['Collapse the agents panel', 'H2', 'Agent-to-agent chat log', 'Add agents to Yoke']);
  assert.match(order[4], /working/, 'the total comes last');
  assert.equal(order.length, 5);
  assert.equal(await host.page.locator('aside.panel > .panel-head .unread-badge').count(), 0, 'no count of what is new on the log');
  assert.deepEqual(await total(host.page), await rowMarks(host.page), 'the total counts the rows as drawn');
  assert.equal(await host.page.locator('aside.panel .owner-head button[aria-label^="Add agents"]').count(), 0, 'no person row has Add agents');
  await host.page.locator('aside.panel > .panel-head').screenshot({ path: `${out}/1-header-${tag}.png` });
  await host.page.locator('aside.panel > .panel-head button.panel-add-agent').click();
  await host.page.locator('.dialog[aria-label^="Add agents"]').waitFor({ timeout: 5000 });
  await host.page.keyboard.press('Escape');

  // Folding the panel away, across a reload, and opening it again.
  await host.page.locator('aside.panel > .panel-head button.agents-collapse').click();
  await host.page.locator('aside.panel').waitFor({ state: 'detached' });
  const reopen = host.page.locator('header.app-bar button.agents-panel-open');
  await reopen.waitFor();
  await host.page.screenshot({ path: `${out}/2-folded-${tag}.png` });
  await host.page.reload();
  await host.page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await reopen.waitFor({ timeout: 15000 });
  assert.equal(await host.page.locator('aside.panel').count(), 0, 'a reload keeps it folded');
  // On the Board, which has no agents panel, the bar has no button for it.
  await host.page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await host.page.locator('main.board').waitFor();
  assert.equal(await reopen.count(), 0, 'the Board has no button to open the agents panel');
  await host.page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  await reopen.click();
  await host.page.locator('aside.panel li.agent').first().waitFor();
  assert.equal(await reopen.count(), 0, 'open, the bar has no button for it');

  // The Concierge's live view: the host's level, which Settings changes.
  await host.page.evaluate(async () => {
    const [{ openLive }, { state }] = await Promise.all([import('/src/components/liveView.ts'), import('/src/app.ts')]);
    openLive(state.projects.find((p) => p.name === 'Yoke'), 'sous');
  });
  const level = host.page.locator('.live-view .live-autonomy');
  await level.waitFor({ timeout: 10000 });
  assert.match(await level.textContent(), /^Autonomy: /);
  await host.page.locator('.live-view').screenshot({ path: `${out}/3-concierge-live-${tag}.png` });
  await level.click();
  await host.page.locator('.settings-nav [aria-current="location"]', { hasText: 'Autonomy' }).waitFor({ timeout: 5000 });
  assert.deepEqual(host.errors, []);
  await host.context.close();

  // An admitted Owner may add agents; a Collaborator may not.
  for (const [query, add] of [['?mode=guest&access=owner&relay=up&update=none', true], ['?mode=guest&relay=up&update=none', false]]) {
    const guest = await open(query);
    const seen = await header(guest.page);
    console.log(query, seen);
    assert.equal(seen.some((l) => l.startsWith('Add agents to ')), add, `${query}: Add agents in the header`);
    assert.equal(await guest.page.locator('aside.panel .owner-head button[aria-label^="Add agents"]').count(), 0);
    assert.deepEqual(guest.errors, []);
    await guest.context.close();
  }
  console.log('ok agents panel header');
} finally {
  await browser.close();
}
