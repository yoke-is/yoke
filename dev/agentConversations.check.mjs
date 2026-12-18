// Headless check: what a project's agents said to each other opens from the agents panel at the top
// right, which counts what's new there; the sidebar no longer lists it.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/agentConversations.check.mjs OUT_DIR
// With --base, the run on main takes the before shots and fails: there the sidebar lists them.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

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

  const open = head.getByRole('button', { name: /^Agent-to-agent chat log, 5 new$/ });
  assert.equal(await open.locator('.unread-badge').textContent(), '5', 'the panel counts what is new between the agents');
  await head.screenshot({ path: `${out}/${tag}-2-panel-head.png` });
  await open.click();
  const log = page.getByRole('complementary', { name: 'Agent-to-agent chat log' });
  await log.getByText('Line 5').waitFor();
  await page.screenshot({ path: `${out}/${tag}-3-log-open.png` });

  // Another project's log is one click on its row and one on its panel's button.
  await page.keyboard.press('Escape');
  const openProjects = async () => { if (!(await page.locator('nav.side .project-menu').count())) await page.locator('nav.side .project-switch').click(); };
  await openProjects();
  await side.locator('.proj', { has: page.locator('.name', { hasText: 'Relay' }) }).click();
  await page.locator('aside.panel > .panel-head', { hasText: 'Agents in Relay' }).getByRole('button', { name: /^Agent-to-agent chat log/ }).click();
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
  console.log(`${tag}: agent conversations open from the agents panel, with their count`);
} finally {
  await browser.close();
}
