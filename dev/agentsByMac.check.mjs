// Headless check: one person's agents on two Macs, recorded under two names, show under one header
// with their avatar: this Mac, then the other Mac, each with its lead and the lead's agents nested.
// A guest's agents follow under their own header. Clicking the other Mac's name, or its lead's live
// screen, shows that screen over this project's chat and leaves the window in this project; its
// chat opens from the row's menu, with the way back. A remote agent's Instructions, Autonomy and task
// open over this project as well.
//   python3 scripts/check-ui.py -- node dev/agentsByMac.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?macs&signedin&firstsignin&ownphoto`);
  await page.locator('html[data-mock-ready]').waitFor();
  const prompt = page.locator('.update-prompt');
  if (await prompt.count()) await prompt.locator('button').first().click();
  const panel = page.locator('aside.panel');
  await panel.locator('.remote-cook[data-cook="ph-1"]').waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await panel.screenshot({ path: `${out}/agents-by-mac-${tag}.png` });
  const lines = await panel.locator('.owner-head, .mac-head, .agent').evaluateAll((els) => els.map((el) => {
    if (el.classList.contains('owner-head')) return `# ${el.querySelector('.owner-name').textContent.trim()}${el.querySelector('.avatar img') ? ' (photo)' : ''}`;
    if (el.classList.contains('mac-head')) return `@ ${el.querySelector('.name').textContent.trim()}`;
    const depth = el.classList.contains('agent-child') ? '    ' : '  ';
    // A closed row on a task shows the task's pill in place of the name; its caret still names it.
    const name = el.querySelector('.name')?.textContent ?? el.querySelector('.caret').getAttribute('aria-label').replace(/^Details for /, '');
    return `${depth}${name.trim()}`;
  }));
  console.log(lines.join('\n'));
  assert.deepEqual(lines, [
    '# DROdio (photo)',
    '@ This Mac',
    '  AD',
    '    hazel',
    '    maple',
    '    otter',
    '@ Pool House iMac',
    '  AP',
    '    ph-1',
    '    ph-2',
    '    ph-3',
    '    ph-4',
    '# Mark Ku',
    '  mark-1',
    '  mark-2',
  ]);
  assert.equal(await panel.getByText('Remote', { exact: true }).count(), 0, 'no Remote section');
  assert.equal(await panel.locator('.owner-head', { hasText: 'example.com' }).count(), 0, 'no login as a header');
  // Both leads are drawn by the same row: the kind's mark inside the caret pill. Only this Mac's carries the fleet's Lead badge.
  const leadShape = (sel) => panel.locator(sel).evaluate((el) => [...el.querySelector('.caret').children].map((c) => c.className.baseVal ?? c.className).join(' '));
  const [here, there] = [await leadShape('.agent:not(.remote-cook):has(.name:text-is("AD"))'), await leadShape('.remote-cook[data-cook="sous"]')];
  assert.deepEqual([here, there], ['kind icon name lead-badge fleet-lead', 'kind icon name lead-badge']);

  // Where the window is: the header's project, the panel's heading, and this Mac under DROdio.
  const where = async () => [
    await page.locator('header.app-bar h1').textContent(),
    await panel.locator('h2', { hasText: 'Agents in' }).first().textContent(),
    await panel.locator('.mac-head .name').evaluateAll((els) => els.map((el) => el.textContent.trim())),
  ];
  const before = await where();
  assert.deepEqual(before, ['Yoke', 'Agents in Yoke', ['This Mac', 'Pool House iMac']]);
  // The Mac's name: its lead's live screen, in place.
  await panel.locator('.remote-mac button.name').click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${out}/agents-by-mac-name-click-${tag}.png` });
  assert.deepEqual(await where(), before, 'clicking the Mac stays in Yoke');
  assert.equal(await page.locator('.live-view').getAttribute('aria-label'), 'Live view of AP');
  await page.locator('.live-view > header > .live-close:not(.live-popout)').click();
  // The lead's own row: Show the live screen, in place too.
  const ap = panel.locator('.remote-cook[data-cook="sous"]');
  if (!(await ap.locator('button.peek').count())) await ap.locator('.caret').first().click();
  await ap.locator('button.peek').click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${out}/agents-by-mac-live-click-${tag}.png` });
  assert.deepEqual(await where(), before, 'opening AP\'s live screen stays in Yoke');
  assert.equal(await page.locator('.live-view').getAttribute('aria-label'), 'Live view of AP');
  await page.locator('.live-view > header > .live-close:not(.live-popout)').click();

  // A remote agent's Instructions and Autonomy open over this project too, as does its task.
  const ph1 = panel.locator('.remote-cook[data-cook="ph-1"]');
  if ((await ph1.locator('.caret').first().getAttribute('aria-expanded')) !== 'true') await ph1.locator('.caret').first().click();
  for (const [item, title, shot] of [['Instructions', 'Instructions for ph-1', 'instructions'], ['Autonomy', "ph-1's autonomy", 'autonomy']]) {
    await ph1.hover();
    await ph1.locator('.more-btn').click();
    await ph1.getByRole('menuitem', { name: item, exact: true }).click();
    const dialog = page.locator(`[role=dialog][aria-label="${title}"]`);
    await dialog.waitFor();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/agents-by-mac-${shot}-${tag}.png` });
    assert.deepEqual(await where(), before, `${item} stays in Yoke`);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  }
  await ph1.locator('.task-pill').first().click();
  const task = page.locator('.task-panel');
  await task.waitFor();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${out}/agents-by-mac-task-${tag}.png` });
  assert.deepEqual(await where(), before, 'its task stays in Yoke');
  assert.equal((await task.locator('.pill-id').first().textContent()).trim(), 'task-ph1', 'the task is ph-1\'s');
  await page.keyboard.press('Escape');
  await task.waitFor({ state: 'detached' });

  // Its chat opens from the row's menu, with a visible way back.
  await panel.locator('.remote-mac').hover();
  await panel.locator('.remote-mac .more-btn').click();
  await panel.locator('.remote-mac [role=menuitem][aria-label="Open its chat"]').click();
  const back = page.locator('aside.panel .remote-switch .back');
  await back.waitFor();
  assert.equal(await back.textContent(), 'Back to Yoke');
  await page.locator('aside.panel').screenshot({ path: `${out}/agents-by-mac-opened-${tag}.png` });
  await back.click();
  await page.locator('aside.panel h2', { hasText: 'Agents in Yoke' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('ok agents by Mac');
} finally {
  await browser.close();
}
