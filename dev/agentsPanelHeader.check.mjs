// Headless check of the agents panel's header: it reads collapse, the heading, the agents'
// latest pictures, Add agents for whoever may add them, then the total of
// the agents listed, which matches the rows' own marks. Collapse folds the panel away for this
// window, a reload keeps it folded, and the app bar's button opens it again. The Concierge's live
// view shows the host's autonomy, which opens Settings → Autonomy. A long project name shortens
// while the band's buttons and ? keep their line, at the default and the narrowest panel; focus
// moves to the button that undoes a fold; a side panel hides the bar's button; and a narrow guest
// window, which opens its Agents pane from the bar, has no fold.
//   python3 scripts/check-ui.py -- node dev/agentsPanelHeader.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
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
  // The band in reading order: its line's fold button, heading and buttons, then the total.
  const header = (page) => page.locator('aside.panel > .panel-head').evaluate((head) =>
    [...head.children].flatMap((c) => (c.classList.contains('panel-title') ? [...c.children] : [c])).map((c) => c.getAttribute('aria-label') ?? c.tagName));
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
  assert.deepEqual(order.slice(0, 4), ['Collapse the agents panel', 'H2', 'Latest pictures from the agents', 'Connect your Claude Code or Codex subscription']);
  assert.match(order[4], /working/, 'the total comes last');
  assert.equal(order.length, 5);
  assert.equal(await host.page.locator('aside.panel > .panel-head .unread-badge').count(), 0, 'no count of what is new on the log');
  assert.deepEqual(await total(host.page), await rowMarks(host.page), 'the total counts the rows as drawn');
  assert.equal(await host.page.locator('aside.panel .owner-head button[aria-label^="Connect your Claude Code or Codex subscription"]').count(), 0, 'no person row has Add agents');
  await host.page.locator('aside.panel > .panel-head').screenshot({ path: `${out}/1-header-${tag}.png` });
  // A long name: it shortens, and the band's buttons and its ? stay on the heading's line.
  for (const width of [264, 200]) {
    await host.page.evaluate(async (w) => {
      const { state, render } = await import('/src/app.ts');
      state.projects.find((p) => p.id === state.selected).name = 'A project with a very long name indeed';
      document.documentElement.style.setProperty('--panel-w', `${w}px`);
      render();
    }, width);
    await host.page.waitForTimeout(300);
    const line = await host.page.locator('aside.panel > .panel-head').evaluate((head) => {
      const mid = (el) => { const b = el.getBoundingClientRect(); return Math.round(b.top + b.height / 2); };
      const name = head.querySelector('.panel-name');
      return {
        mids: ['.agents-collapse', 'h2 .panel-name', 'h2 .help-ask', '.panel-add-agent'].map((q) => { const el = head.querySelector(q); return el ? mid(el) : null; }),
        clipped: name.scrollWidth > name.clientWidth,
        inside: [...head.querySelectorAll('button')].every((b) => b.getBoundingClientRect().right <= head.getBoundingClientRect().right + 0.5),
      };
    });
    console.log(width, line);
    assert.ok(line.mids.every((m) => m !== null && Math.abs(m - line.mids[0]) <= 2), `${width}px: the band's buttons and ? share the heading's line`);
    assert.ok(line.clipped, `${width}px: the long name shortens`);
    assert.ok(line.inside, `${width}px: no button spills out of the band`);
    await host.page.locator('aside.panel > .panel-head').screenshot({ path: `${out}/1-header-long-${width}-${tag}.png` });
  }
  await host.page.evaluate(async () => {
    const { state, render } = await import('/src/app.ts');
    state.projects.find((p) => p.id === state.selected).name = 'Yoke';
    document.documentElement.style.removeProperty('--panel-w');
    render();
  });
  await host.page.locator('aside.panel > .panel-head button.panel-add-agent').click();
  await host.page.locator('.dialog[aria-label^="Connect your Claude Code or Codex subscription"]').waitFor({ timeout: 5000 });
  await host.page.keyboard.press('Escape');

  // Folding the panel away, across a reload, and opening it again: the counts stay on their row,
  // one below the app bar.
  const oneRowDown = async (when) => {
    const at = await host.page.evaluate(() => {
      const box = (q) => { const { top, bottom } = document.querySelector(q).getBoundingClientRect(); return { top, bottom }; };
      return { bar: box('header.app-bar'), row: box('main.chat > .build-bar'), counts: box('button.agents-panel-open .agent-counts') };
    });
    console.log(when, JSON.stringify(at));
    assert.ok(at.counts.top >= at.bar.bottom && at.counts.bottom <= at.row.bottom, `${when}: the counts sit on the row below the app bar`);
  };
  await host.page.locator('aside.panel > .panel-head button.agents-collapse').click();
  await host.page.locator('aside.panel').waitFor({ state: 'detached' });
  const reopen = host.page.locator('button.agents-panel-open');
  await reopen.waitFor();
  assert.ok(await reopen.evaluate((b) => b === document.activeElement), 'the keyboard goes on from the button that opens it');
  // Its button keeps the panel's total, so an agent that needs the person still shows.
  assert.match(await reopen.getAttribute('aria-label'), /^Open the agents panel: \d+ working, \d+ idle.* need/);
  assert.ok(await reopen.locator('.agent-count.count-red').count(), 'the red count shows on the button');
  await host.page.screenshot({ path: `${out}/2-folded-${tag}.png` });
  await oneRowDown('folded');
  await host.page.reload();
  await host.page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await reopen.waitFor({ timeout: 15000 });
  assert.equal(await host.page.locator('aside.panel').count(), 0, 'a reload keeps it folded');
  await host.page.screenshot({ path: `${out}/2-folded-reopened-${tag}.png` });
  await oneRowDown('reopened');
  // On the Board, which has no agents panel, the bar has no button for it.
  await host.page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await host.page.locator('main.board').waitFor();
  assert.equal(await reopen.count(), 0, 'the Board has no button to open the agents panel');
  await host.page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  await reopen.waitFor();
  // A side panel in the panel's place: the bar has no button that would open nothing.
  await host.page.evaluate(async () => {
    const [{ openAgentChatLog }, { state, render }] = await Promise.all([import('/src/components/agentChatLogPanel.ts'), import('/src/app.ts')]);
    openAgentChatLog(state.selected);
    render();
  });
  await host.page.getByRole('complementary', { name: 'Agent-to-agent chat log' }).waitFor();
  assert.equal(await reopen.count(), 0, 'with the log open, the bar has no button for the agents panel');
  await host.page.keyboard.press('Escape');
  await reopen.waitFor();
  await reopen.click();
  await host.page.locator('aside.panel li.agent').first().waitFor();
  assert.equal(await reopen.count(), 0, 'open, the bar has no button for it');
  assert.ok(await host.page.locator('aside.panel button.agents-collapse').evaluate((b) => b === document.activeElement), 'the keyboard goes on from the fold button');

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

  // Folded, a task or a thread laid over the chat leaves the button and its red count in sight, and
  // the button still opens the panel.
  for (const engine of [chromium, webkit]) {
    const other = await engine.launch();
    for (const width of [760, 1280]) for (const over of ['task', 'thread']) {
      const context = await other.newContext({ viewport: { width, height: 860 } });
      await context.addInitScript(() => localStorage.setItem('yoke.panes.main', JSON.stringify({ panelCollapsed: true })));
      const page = await context.newPage();
      await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&silent=1&filed`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const opener = page.locator('button.agents-panel-open');
      await opener.locator('.agent-counts').waitFor({ timeout: 15000 });
      const red = opener.locator('.agent-count.count-red');
      await red.waitFor();
      const at = `${engine.name()} ${width}px, ${over} open`;
      let laid;
      if (over === 'task') {
        await page.evaluate(async () => {
          const [{ openChatTask }, { selectedProject }] = await Promise.all([import('/src/components/chatTaskPanel.ts'), import('/src/app.ts')]);
          openChatTask(selectedProject().id, 'yoke-7k2.4', null);
        });
        laid = page.locator('.window > .task-panel .drawer');
      } else {
        await page.locator('.thread [data-focus-key^="thread:"]').first().click();
        laid = page.locator('.window > .thread-panel');
      }
      await laid.waitFor();
      await page.waitForTimeout(300);
      assert.equal(await opener.count(), 1, `${at}: the button that opens the agents panel stays`);
      const seen = await opener.evaluate((b) => [b, ...b.querySelectorAll('.agent-count')].map((el) => {
        const r = el.getBoundingClientRect();
        return b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      }));
      console.log(at, { red: await red.count(), seen });
      assert.ok(seen.length > 1 && seen.every(Boolean), `${at}: nothing covers the button or its counts`);
      assert.equal(await red.count(), 1, `${at}: the red count stays`);
      await page.screenshot({ path: `${out}/2-folded-${over}-${engine.name()}-${width}-${tag}.png` });
      await opener.click();
      await page.locator('aside.panel').waitFor({ state: 'attached' });
      assert.equal(await laid.count(), 1, `${at}: opening the panel keeps the ${over}`);
      await laid.locator(over === 'task' ? 'button[aria-label^="Close"]' : '.side-panel-close').first().click();
      await laid.waitFor({ state: 'detached' });
      await page.locator('aside.panel li.agent').first().click({ trial: true });
      await context.close();
    }
    await other.close();
  }

  // An admitted Owner may add agents; a Collaborator may not.
  for (const [query, add] of [['?mode=guest&access=owner&relay=up&update=none', true], ['?mode=guest&relay=up&update=none', false]]) {
    const guest = await open(query);
    const seen = await header(guest.page);
    console.log(query, seen);
    assert.equal(seen.some((l) => l.startsWith('Connect your Claude Code or Codex subscription')), add, `${query}: Add agents in the header`);
    assert.equal(await guest.page.locator('aside.panel .owner-head button[aria-label^="Connect your Claude Code or Codex subscription"]').count(), 0);
    assert.deepEqual(guest.errors, []);
    await guest.context.close();
  }
  // A narrow guest window opens its Agents pane from the bar: a fold saved in a wide one doesn't
  // take that away, and the panel has no fold of its own there.
  {
    const context = await browser.newContext({ viewport: { width: 700, height: 860 }, deviceScaleFactor: 2 });
    await context.addInitScript(() => localStorage.setItem('yoke.panes.main', JSON.stringify({ panelCollapsed: true })));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=owner&relay=up&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const pane = page.locator('header.app-bar [aria-controls="guest-agents"]');
    await page.locator('aside.panel').waitFor({ state: 'attached', timeout: 15000 });
    assert.equal(await page.locator('header.app-bar button.agents-panel-open').count(), 0, 'no fold button in a narrow guest window');
    assert.equal(await page.locator('aside.panel button.agents-collapse').isVisible(), false, 'the panel has no fold of its own there');
    assert.equal(await pane.count(), 1, 'the bar keeps its Agents pane button');
    await pane.click();
    await page.locator('aside.panel li.agent').first().waitFor();
    await page.screenshot({ path: `${out}/4-narrow-guest-${tag}.png` });
    assert.deepEqual(errors, []);
    await context.close();
  }
  // Folded, a failed restart is still read out, once, though its note isn't drawn.
  {
    const { page, errors, context } = await open('?update=none&silent=1');
    await page.locator('aside.panel > .panel-head button.agents-collapse').click();
    await page.locator('button.agents-panel-open').waitFor();
    const says = "couldn't start this project's agents again";
    const heard = () => page.locator('.restart-live p').filter({ hasText: says }).count();
    assert.equal(await heard(), 0);
    await page.evaluate(async () => {
      const { state, render } = await import('/src/app.ts');
      state.status.set(state.selected, { kind: 'restart_failed', message: 'exit 1' });
      render();
      render();
    });
    assert.equal(await heard(), 1, 'a failed restart is read out while the panel is folded');
    assert.equal(await page.locator('.restart-chat').getByText(says).count(), 1, 'the chat says it');
    assert.equal(await page.getByText(says).filter({ visible: true }).count(), 2, 'only the chat and the read-out line hold the words');
    assert.equal(await page.locator('.restart-unseen').first().isVisible(), false, 'nothing of the note shows');
    await page.screenshot({ path: `${out}/5-folded-restart-failed-${tag}.png` });
    await page.evaluate(async () => {
      const { state } = await import('/src/app.ts');
      state.status.set(state.selected, { kind: 'restart_failed', message: 'exit 1' });
      document.querySelector('button.agents-panel-open').click();
    });
    await page.locator('aside.panel .restart-failed').waitFor();
    assert.equal(await heard(), 1, 'opening the panel does not read it again');
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('ok agents panel header');
} finally {
  await browser.close();
}
