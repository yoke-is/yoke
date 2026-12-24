// Headless check: what a project's agents said to each other opens from the button in the agents
// panel's header, which shows no count of what's new; the sidebar doesn't list it.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/agentConversations.check.mjs OUT_DIR
// With --base, the run on main takes the before shots and fails: there the sidebar lists them.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { openProjectMenu } from './projectMenu.mjs';
import { openAgentLog } from './openAgentLog.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });

// Two projects whose agents have said 5 lines since the person last looked.
const projects = ['Yoke', 'Relay'].map((name, i) => ({ id: `01TALK${i}`, name, folder: `/Users/me/code/t${i}`, kitchen: { host: 'local', name: `t${i}` } }));
const at = Date.now() - 60 * 60_000;
const thread = (id) => [
  { type: 'sent', id: 'ask', at, text: 'What is left?', to: id, label: 'AD' },
  ...Array.from({ length: 5 }, (_, n) => ({ type: 'agent_chat', id: `talk${n}`, at: at + 10 + n, from: { name: 'fern', project: id }, to: { name: 'AD', project: id }, text: `Line ${n + 1}` })),
];
const start = { k: 'sent|ask', n: 0 };
const read = Object.fromEntries(projects.flatMap(({ id }) => [[id, start], [`${id}#agents`, start]]));

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(({ projects, threads, read }) => {
    if (localStorage.getItem('yoke.inbox.read')) return;
    localStorage.setItem('yoke-mock-projects', JSON.stringify(projects));
    for (const [id, events] of Object.entries(threads)) localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events));
    localStorage.setItem('yoke.inbox.read', JSON.stringify({ host: read }));
  }, { projects, threads: Object.fromEntries(projects.map(({ id }) => [id, thread(id)])), read });
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const head = page.locator('aside.panel > .panel-head', { hasText: 'Agents in Yoke' });
  await head.waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/${tag}-1-chat.png` });
  const side = page.getByRole('navigation', { name: 'Projects' });
  assert.equal(await side.locator('.agent-talk, [aria-label="Agent conversations"]').count(), 0, 'the sidebar lists no agent conversations');

  assert.equal(await head.locator('.unread-badge').count(), 0, 'the panel puts no count of what is new between the agents on its heading');
  await head.screenshot({ path: `${out}/${tag}-2-panel-head.png` });
  const opener = head.getByRole('button', { name: 'Agent-to-agent chat log', exact: true });
  await opener.click();
  const log = page.getByRole('complementary', { name: 'Agent-to-agent chat log' });
  await log.getByText('Line 5').waitFor();
  await page.screenshot({ path: `${out}/${tag}-3-log-open.png` });

  await page.keyboard.press('Escape');
  await log.waitFor({ state: 'detached' });
  assert.ok(await opener.evaluate((b) => b === document.activeElement), 'closing the log gives the keyboard back to its button');

  // Another project's log, with that project on screen.
  const openProjects = () => openProjectMenu(page);
  await openProjects();
  await side.locator('.proj', { has: page.locator('.name', { hasText: 'Relay' }) }).click();
  await page.locator('aside.panel > .panel-head', { hasText: 'Agents in Relay' }).waitFor();
  await openAgentLog(page, 'Relay');
  await log.getByText('Line 5').waitFor();

  // From the Board, where there is no agents panel, the command palette opens it.
  await page.keyboard.press('Escape');
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('aside.panel > .panel-head').waitFor({ state: 'detached' });
  await page.keyboard.press('Meta+k');
  await page.getByRole('combobox', { name: 'Search commands' }).fill('agent conversations');
  const found = page.getByRole('group', { name: 'Agent conversations' });
  await found.getByText('Yoke').waitFor();
  await page.screenshot({ path: `${out}/${tag}-4-palette.png` });
  await page.keyboard.press('Enter');
  await log.getByText('Line 5').waitFor();
  await page.screenshot({ path: `${out}/${tag}-5-board-log.png` });
  assert.deepEqual(errors, []);
  console.log(`${tag}: agent conversations open from the agents panel and Search`);
} finally {
  await browser.close();
}
