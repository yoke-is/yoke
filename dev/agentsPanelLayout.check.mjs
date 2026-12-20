// The Agents panel's resting and hovered rows in the browser mock.
//   python3 scripts/check-ui.py [--base REF] -- node dev/agentsPanelLayout.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const clear = 'rgba(0, 0, 0, 0)';
const layout = (row) => row.evaluate((el) => {
  const { x, y, height } = el.getBoundingClientRect();
  return { x, y, height, bottom: y + height };
});
const backgrounds = (row) => row.evaluate((el) => ({
  row: getComputedStyle(el).backgroundColor,
  pill: getComputedStyle(el.querySelector('.agent-pill')).backgroundColor,
}));

await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 760 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Use the same mock swarms and agent statuses on both revisions, with the requested lead names.
  await page.addInitScript(() => {
    localStorage.setItem('yoke-mock-projects', JSON.stringify([
      { id: '01SEEDLOCAL', name: 'Yoke', folder: '/Users/me/agents/yoke', kitchen: { host: 'local', name: 'yoke' }, chief: 'Dragon' },
      { id: '01SEEDREMOTE', name: 'Pool House iMac', folder: '/Users/me/Plow/agents/pool-house-imac', kitchen: { host: 'imac', name: 'pool-house-imac' }, chief: 'AP' },
    ]));
  });
  await page.goto(`${process.env.YOKE_MOCK_URL}?remotecooks&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const panel = page.locator('aside.panel');
  const agent = (name) => panel.locator('li.agent', { has: page.getByRole('button', { name: `Details for ${name}`, exact: true }) });
  const dragon = agent('Dragon');
  const ap = panel.locator('.remote-cook[data-cook="sous"]');
  const local = [agent('app'), agent('mock')];
  const remote = [agent('ph-1'), agent('ph-2')];
  await dragon.waitFor();
  await ap.waitFor();
  await remote[1].waitFor();
  // Rows swap their name for their task's pill once the task list is read.
  await local[0].locator('.who > .task-pill').waitFor();
  await remote[0].locator('.who > .task-pill').waitFor();
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);

  const beforeHover = await panel.locator('.agent, .agent .agent-pill').evaluateAll((els) =>
    els.map((el) => getComputedStyle(el).backgroundColor));
  await panel.screenshot({ path: `${out}/${tag}-agents-rest.png` });
  const hasWorking = (row) => row.getByText(/^working(?: ·)?$/i).isVisible();
  const workingRole = async (row) => (await row.locator('.agent-state, .role').allTextContents()).join(' ');
  const activity = {
    localWorkingRole: await workingRole(local[0]),
    remoteWorkingRole: await workingRole(remote[0]),
    remoteLeadState: await ap.locator('.agent-state').innerText(),
    localIdleWorking: await hasWorking(agent('reviewer')),
    remoteIdleWorking: await hasWorking(agent('ph-3')),
    heldReason: await agent('ph-4').getByText(/permission prompt/i).isVisible(),
  };
  const names = await panel.locator('.agent .who .name').evaluateAll((els) =>
    els.map((el) => [el.textContent.trim(), getComputedStyle(el).fontWeight]));
  const [localLead, remoteLead, firstLocal, secondLocal, firstRemote, secondRemote] = await Promise.all(
    [dragon, ap, ...local, ...remote].map(layout),
  );
  const hovered = [];
  for (const row of [local[0], remote[0]]) {
    // Hover the row outside the name so the rest of the row must respond too.
    await row.hover({ position: { x: 150, y: 10 } });
    hovered.push(await backgrounds(row));
  }
  await panel.screenshot({ path: `${out}/${tag}-agents-hover.png` });
  await page.mouse.move(0, 0);
  const afterHover = await backgrounds(remote[0]);

  await remote[0].getByRole('button', { name: 'Details for ph-1', exact: true }).click();
  await remote[0].getByText(/Build the remote feature/).first().waitFor();
  const detail = await remote[0].locator('.now').innerText();
  const openWeight = await remote[0].locator('.name').evaluate((el) => getComputedStyle(el).fontWeight);
  await page.mouse.move(0, 0);
  await panel.screenshot({ path: `${out}/${tag}-agents-activity.png` });

  await test('agent row backgrounds are plain at rest and gray on hover', () => {
    assert.deepEqual([...new Set(beforeHover)], [clear], 'rows and pills at rest');
    for (const { row, pill } of hovered) {
      assert.notEqual(row, clear, 'the hovered row shows a background');
      const channels = row.match(/\d+(?:\.\d+)?/g).slice(0, 3).map(Number);
      assert.ok(Math.max(...channels) - Math.min(...channels) <= 8, `the hover background is neutral (${row})`);
      assert.equal(pill, clear, 'the name and mark share the row background');
    }
    assert.deepEqual(afterHover, { row: clear, pill: clear }, 'hover color clears when the pointer leaves');
  });
  await test('agent names are regular while working and held states remain visible', () => {
    assert.deepEqual(names.filter(([, weight]) => weight !== '400'), [], 'names with a non-regular weight');
    assert.equal(openWeight, '400', 'expanded name has regular weight too');
    assert.deepEqual(activity, {
      // A closed row on a task shows its pill in place of its name, role and state word.
      localWorkingRole: '',
      remoteWorkingRole: '',
      // The lead's state word is followed by its role, concierge.
      remoteLeadState: 'working ·',
      localIdleWorking: false,
      remoteIdleWorking: false,
      heldReason: true,
    });
    assert.match(detail, /Build the remote feature/);
  });
  await test('local and remote child rows use the same heights and gaps', () => {
    assert.deepEqual(
      [firstLocal.height, secondLocal.height, secondLocal.y - firstLocal.bottom],
      [firstRemote.height, secondRemote.height, secondRemote.y - firstRemote.bottom],
    );
  });
  await test('local and remote agents indent equally under Dragon and AP', () => {
    const localIndent = firstLocal.x - localLead.x;
    const remoteIndent = firstRemote.x - remoteLead.x;
    assert.equal(localIndent, remoteIndent, 'lead-relative child offsets');
    assert.ok(localIndent > 0, 'both children are inset');
  });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
