// Headless check: agents here, on an iMac and on a Mini whose tickets open with no task id each show
// the task they claimed on the open project's board, as the same pill with its priority and size. A
// row with no task to show says why, and another Mac's task opens over the project on screen.
//   python3 scripts/check-ui.py -- node dev/remoteTaskPills.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const HERE = '01SEEDLOCAL';
const IMAC = '01SEEDREMOTE';
const MINI = '01SEEDMINI';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const open = async (listFails = false) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    page.on('pageerror', (e) => { throw e; });
    // Answer the reads the rows are drawn from before the page's own mock does.
    await page.addInitScript(({ HERE, IMAC, MINI, listFails }) => {
      const agent = (name, more = {}) => ({ name, role: 'eng', state: 'busy', active: `t-${name}`, backend: 'claude', ...more });
      const agents = { [HERE]: [agent('hazel')], [IMAC]: [agent('ph-61'), agent('ph-62')], [MINI]: [agent('101')] };
      const task = (id, assignee) => ({ id, title: `Work for ${assignee}`, description: '', status: 'in_progress', issue_type: 'task', priority: 1, assignee, labels: ['size:S'], parent: null, dependencies: [], created_at: null, updated_at: '2026-12-22T00:00:00Z', closed_at: null });
      const board = [task('yoke-a1', 'hazel'), task('yoke-a2', 'imac-ph-61'), task('yoke-a3', 'mini-101')];
      const answers = {
        kitchen_status: (a) => agents[a.id] && { kitchen_id: a.id, agents: agents[a.id] },
        agent_brief: (a) => agents[a.id] && { tickets: Object.fromEntries(agents[a.id].map((x) => [x.active, '#2481 merged, so carry on with the draft'])), last_reports: {} },
        beads_list: (a) => {
          if (listFails) throw { kind: 'failed', message: 'no answer' };
          if (a.id === HERE) return { version: 'v1', beads: board };
          throw { kind: 'failed', message: 'no beads database found' };
        },
      };
      let internals;
      Object.defineProperty(window, '__TAURI_INTERNALS__', {
        configurable: true,
        get: () => internals,
        set: (v) => {
          internals = new Proxy(v, {
            get: (t, k) => (k !== 'invoke' ? t[k] : async (cmd, args, options) => {
              const own = answers[cmd]?.(args ?? {});
              if (own) return own;
              const result = await t.invoke(cmd, args, options);
              if (cmd !== 'list_projects') return result;
              return [...result, { id: MINI, name: 'Pool House Mac Mini', folder: '/Users/me/Plow/agents/mini', kitchen: { host: 'DROdio-Mac-Mini.local', name: 'mini' }, chief: 'MM' }];
            }),
          });
        },
      });
    }, { HERE, IMAC, MINI, listFails });
    await page.goto(process.env.YOKE_MOCK_URL);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const panel = page.locator('aside.panel');
    await panel.locator('.remote-cook[data-cook="101"]').waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1500);
    return { page, panel };
  };
  // What a closed row says after its mark and arrow.
  const says = (row) => row.locator('.who').evaluate((el) => [...el.children].slice(1).map((x) => x.textContent.replace(/\s+/g, ' ').trim()).join(' | '));

  const { page, panel } = await open();
  await page.screenshot({ path: `${out}/remote-task-pills.png` });
  await panel.screenshot({ path: `${out}/remote-task-pills-panel.png` });
  const here = await says(panel.locator('.agent.busy:not(.remote-cook):not(.mac-head)').first());
  const cook = (name) => panel.locator(`.remote-cook[data-cook="${name}"]`);
  console.log('here:', here, '\nimac:', await says(cook('ph-61')), '\nmini:', await says(cook('101')), '\nno task:', await says(cook('ph-62')));
  assert.equal(here, 'task-a1 P1 S');
  assert.equal(await says(cook('ph-61')), 'task-a2 P1 S');
  assert.equal(await says(cook('101')), 'task-a3 P1 S');
  assert.equal(await cook('ph-62').locator('.task-gap').innerText(), 'No task found in this project');
  // The reason leaves the name and its state whole.
  const whole = (row) => row.locator('.name').evaluate((el) => el.scrollWidth <= el.clientWidth);
  assert.ok(await whole(cook('ph-62')), 'the name is not cut');
  const title = await page.locator('header.app-bar h1').textContent();
  await cook('ph-61').locator('.pill-open').click();
  const task = page.locator('.task-panel');
  await task.waitFor({ timeout: 10000 });
  assert.equal((await task.locator('.pill-id').first().textContent()).trim(), 'task-a2');
  assert.equal(await page.locator('header.app-bar h1').textContent(), title, 'the project on screen stays');
  await page.screenshot({ path: `${out}/remote-task-open.png` });
  await page.close();

  const failed = await open(true);
  await failed.panel.screenshot({ path: `${out}/remote-task-not-read-panel.png` });
  const unread = failed.panel.locator('.remote-cook[data-cook="ph-61"]');
  assert.equal(await unread.locator('.task-gap').innerText(), 'Task not read');
  assert.ok(await whole(unread), 'the name is not cut');
  console.log('ok');
} finally {
  await browser.close();
}
