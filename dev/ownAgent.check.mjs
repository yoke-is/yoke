// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/ownAgent.check.mjs OUT_DIR
// An admitted Owner of a joined project, on a Mac with projects of its own, adds an agent of
// their own: it starts on their Mac and shows in the joined project under them, with nothing
// waiting for the host. Agents already running there show only in their own window until they add
// one. An agent on the host's Mac still waits for the host.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { openProjectMenu } from './projectMenu.mjs';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const url = (q) => {
  const u = new URL(process.env.YOKE_MOCK_URL);
  u.search = new URLSearchParams({ access: 'owner', relay: 'up', silent: '1', update: 'none', ...q });
  return u.href;
};
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const open = async (q) => {
    await page.goto(url(q));
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  };

  await open({ joined: '1', held: '1', project: 'Launch', nodeagents: 'running' });
  await openProjectMenu(page);
  await page.getByRole('navigation', { name: 'Projects' }).locator('.proj', { has: page.locator('.name', { hasText: 'Launch' }) }).click();
  await page.locator('.app-bar h1', { hasText: 'Launch' }).waitFor();
  await page.locator('.panel-add-agent').click();
  const dialog = page.locator('.dialog');
  const mine = dialog.locator('form[aria-label="Your own agent"]');
  await mine.waitFor();
  await dialog.screenshot({ path: join(output, `own-agent-${tag}.png`), animations: 'disabled' });
  // The sheet opens with its button in view, in the window Yoke opens at and in the smallest it can be.
  const startButton = mine.getByRole('button', { name: 'Start on this Mac' });
  // Nothing covers or cuts off its top or bottom edge.
  const wholeInView = (b) => b.evaluate((b) => {
    const r = b.getBoundingClientRect();
    return [r.top + 2, r.bottom - 2].every((y) => b.contains(document.elementFromPoint(r.left + r.width / 2, y)));
  });
  // A field reached with the keyboard isn't left under the sheet's foot.
  const fieldsClear = async (when) => {
    for (const name of ['own-agent', 'own-project']) {
      const under = await mine.locator(`[name="${name}"]`).evaluate((f) => {
        f.closest('.dialog').scrollTop = 0;
        f.focus({ preventScroll: true });
        f.scrollIntoView({ block: 'nearest' });
        return f.getBoundingClientRect().bottom - f.form.querySelector('.hire-go').getBoundingClientRect().top;
      });
      assert.ok(under <= 0, `${name} is ${under}px under the foot ${when}`);
    }
  };
  // What the foot says starts in view, above the sheet's edge.
  const saysInView = async (words, when) => {
    await mine.locator('.hire-status', { hasText: words }).waitFor();
    const shown = await mine.locator('.hire-status').evaluate((s) => {
      const [r, d] = [s.getBoundingClientRect(), s.closest('.dialog').getBoundingClientRect()];
      return r.height > 0 && r.top >= d.top && r.bottom <= d.bottom;
    });
    assert.ok(shown, `"${words}" is out of view ${when}`);
  };
  for (const size of [{ width: 1280, height: 820 }, { width: 760, height: 520 }]) {
    await page.setViewportSize(size);
    await dialog.evaluate((d) => { d.scrollTop = 0; });
    await dialog.screenshot({ path: join(output, `own-agent-${size.width}-${tag}.png`), animations: 'disabled' });
    assert.ok(await wholeInView(startButton), `Start on this Mac is out of view at ${size.width} x ${size.height}`);
    await fieldsClear(`at ${size.width} x ${size.height}`);
    if (size.width > 760) continue;
    // Nor once the foot says why it can't start.
    const named = await mine.locator('[name="own-agent"]').inputValue();
    await mine.locator('[name="own-agent"]').fill('two words');
    await dialog.evaluate((d) => { d.scrollTop = 0; });
    await startButton.click();
    await saysInView('A name is letters', `at ${size.width} x ${size.height}`);
    await fieldsClear(`with a notice at ${size.width} x ${size.height}`);
    await dialog.screenshot({ path: join(output, `own-agent-notice-${size.width}-${tag}.png`), animations: 'disabled' });
    await mine.locator('[name="own-agent"]').fill(named);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  // Agents this Mac already runs are listed here alone, until the person adds one.
  const running = dialog.getByRole('list', { name: 'Your running agents' }).locator('li');
  await running.first().waitFor();
  assert.deepEqual(await running.locator('.name').allInnerTexts(), ['Atlas', 'Birch']);
  assert.ok(!['Atlas', 'Birch'].includes(await mine.locator('[name="own-agent"]').inputValue()), 'suggests a free name');
  assert.equal(await page.locator('.owner-offer').count(), 0, 'none is in the project by itself');
  await dialog.getByRole('button', { name: 'Add Atlas' }).click();
  await running.filter({ hasText: 'Sent' }).waitFor();
  const place = mine.locator('[name="own-project"]');
  if (tag === 'after') {
    assert.equal(await place.locator('option:checked').innerText(), 'A new folder for Launch', 'opens on a folder for Launch, not a project of their own');
    assert.deepEqual(await place.locator('optgroup').evaluateAll((all) => all.map((g) => g.label)), ['For Launch', 'Your own projects']);
    const [row, box] = [await mine.boundingBox(), await mine.getByRole('button', { name: 'Choose a folder on this Mac' }).boundingBox()];
    assert.ok(box.width > 40 && box.x + box.width <= row.x + row.width + 1, 'Choose… fits beside the list');
  }
  await mine.locator('[name="own-agent"]').fill('builder-sam');
  await mine.getByRole('button', { name: 'Start on this Mac' }).click();
  await mine.getByText('Started builder-sam on this Mac').waitFor();
  if (tag === 'after') {
    for (const size of [{ width: 1280, height: 820 }, { width: 760, height: 520 }]) {
      const at = `at ${size.width} x ${size.height}`;
      await page.setViewportSize(size);
      await saysInView('Started builder-sam', at);
      assert.ok(await wholeInView(mine.getByRole('button', { name: 'Stop it' })), `Stop it is cut off ${at}`);
      await fieldsClear(`once one has started ${at}`);
      await dialog.screenshot({ path: join(output, `own-agent-started-${size.width}-${tag}.png`), animations: 'disabled' });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  assert.equal(await dialog.locator('.held-agents li').count(), 0, 'nothing waits for the host');
  await dialog.screenshot({ path: join(output, `own-agent-started-${tag}.png`), animations: 'disabled' });

  if (tag === 'after') assert.equal(await place.locator('option:checked').innerText(), 'Launch (/Users/sam/Projects)', 'the next one works there too');

  // The next one runs on Codex, picked with its tile.
  if (tag === 'after') {
    const kinds = mine.getByRole('list', { name: 'Kind of your agent' });
    assert.equal(await kinds.getByRole('button', { name: 'Claude' }).getAttribute('aria-pressed'), 'true');
    await kinds.getByRole('button', { name: 'Codex' }).click();
    await mine.locator('[name="own-agent"]').fill('builder-kai');
    await dialog.screenshot({ path: join(output, `own-agent-codex-${tag}.png`), animations: 'disabled' });
    await mine.getByRole('button', { name: 'Start on this Mac' }).click();
    await mine.getByText('Started builder-kai on this Mac').waitFor();
  }

  // The host's Mac is a choice apart, and still waits for the host.
  await dialog.locator('.where-tile', { hasText: 'Ask for one on' }).click();
  const there = dialog.locator('form[aria-label="Request an agent"]');
  await there.locator('[name="cook"]').fill('helper');
  await there.getByRole('button', { name: 'Send request' }).click();
  await dialog.locator('.held-agents li').filter({ hasText: 'helper waits' }).waitFor();
  await dialog.screenshot({ path: join(output, `own-agent-there-${tag}.png`), animations: 'disabled' });
  // A host whose name is one long word, such as an email address, leaves both choices the same width.
  const widths = await dialog.locator('.add-where').evaluate((group) => {
    for (const words of group.querySelectorAll('.where-host :is(.label, .blurb)')) words.textContent = words.textContent.replace(/Marlow/g, 'someone.with.a.long.name@example-company');
    return [...group.children].map((tile) => ({ box: tile.getBoundingClientRect().width, spill: tile.scrollWidth - tile.clientWidth }));
  });
  assert.equal(widths.length, 2);
  assert.ok(Math.abs(widths[0].box - widths[1].box) < 1 && widths.every((w) => w.spill <= 0), `a long host name keeps the tiles even: ${JSON.stringify(widths)}`);
  await dialog.locator('.add-where').screenshot({ path: join(output, `own-agent-long-name-${tag}.png`), animations: 'disabled' });
  await page.keyboard.press('Escape');

  const row = page.locator('.owner-offer').filter({ hasText: 'builder-sam' });
  await row.waitFor();
  assert.deepEqual((await page.locator('.owner-offer .name').allInnerTexts()).sort(), ['Atlas', ...(tag === 'after' ? ['builder-kai'] : []), 'builder-sam']);
  // Each shows the kind it runs on.
  const kind = (name) => page.locator('.owner-offer').filter({ hasText: name }).locator('.kind').getAttribute('aria-label');
  assert.equal(await kind('builder-sam'), 'Claude Code');
  if (tag === 'after') assert.equal(await kind('builder-kai'), 'Codex');
  assert.match((await row.innerText()).replace(/\s+/g, ' '), /In this project\./);
  await page.locator('.owner-agents-group').screenshot({ path: join(output, `own-agent-listed-${tag}.png`), animations: 'disabled' });

  // It shows with Stop where its person sees the project's agents.
  if (tag === 'after') {
    const node = page.locator('.node-agent', { hasText: 'builder-sam' });
    await node.getByRole('button', { name: 'Stop' }).click();
    await node.getByText('Stopped').waitFor();
    assert.equal(await page.locator('.node-agent', { hasText: 'builder-kai' }).count(), 1, 'the one on Codex is there too');
    assert.equal(await page.locator('.node-agent').count(), 2, "none of their other projects' agents");
    await page.locator('aside.panel').screenshot({ path: join(output, `own-agent-panel-${tag}.png`), animations: 'disabled' });
  }

  // A Mac with no project of its own can add one too.
  await open({ mode: 'guest' });
  await page.locator('.panel-add-agent').click();
  if (tag === 'after') assert.equal(await place.locator('option').count(), 1);
  await dialog.screenshot({ path: join(output, `own-agent-no-project-${tag}.png`), animations: 'disabled' });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
