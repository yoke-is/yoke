// First run in the dev mock: a fresh Mac hosts, runs Host setup, names a first project without
// choosing a folder, and lands on it with only its Concierge and no tasks.
// Run: python3 scripts/check-ui.py -- node scripts/check-first-run.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
if (!process.env.YOKE_MOCK_URL || !process.argv[2]) throw Error('Set YOKE_MOCK_URL and pass a screenshot folder');
const out = process.argv[2];
const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {})});
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 860}});
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // One browser context throughout: the default mock's saved projects and a first run's stay apart.
  const names = async (query) => {
    await page.goto(process.env.YOKE_MOCK_URL + query);
    await page.locator('html[data-mock-ready]').waitFor({state: 'attached'});
    return page.evaluate(async () => (await window.__TAURI_INTERNALS__.invoke('list_projects')).map((p) => p.name));
  };
  const seeded = await names('?update=none');
  assert.ok(seeded.length > 0, 'the default mock has its sample projects');
  await page.goto(process.env.YOKE_MOCK_URL + '?mode=fresh&update=none');
  await page.locator('html[data-mock-ready]').waitFor({state: 'attached'});
  await page.getByRole('button', {name: 'Set up this Mac', exact: true}).click();
  const setup = page.locator('.setup');
  await setup.locator('.setup-steps li').first().waitFor({state: 'attached'});
  assert.equal(await setup.locator('.error').count(), 0, await setup.innerText());
  await page.screenshot({path: `${out}/1-host-setup.png`});
  await setup.getByRole('button', {name: 'Set up this Mac', exact: true}).click();
  await setup.getByRole('button', {name: 'Sign in to Claude', exact: true}).click();
  const open = setup.getByRole('button', {name: 'Create project', exact: true});
  await open.waitFor();
  assert.equal(await setup.locator('.setup-steps li:not(.done)').count(), 0, 'every step done');
  await page.screenshot({path: `${out}/2-ready.png`});
  const field = setup.getByLabel('Project name');
  assert.equal(await field.inputValue(), '', 'no name is filled in');
  await open.click();
  await setup.locator('.error', {hasText: 'Give the project a name.'}).waitFor();
  await field.pressSequentially('Garden plan');
  // Coming back to the window reads the steps again, and that redraw takes nothing from what is typed.
  await page.evaluate(async () => (await import('/src/setup.ts')).refreshSetup());
  await page.keyboard.type(' 2027');
  assert.equal(await field.inputValue(), 'Garden plan 2027', 'the field kept its words and the cursor');
  await page.screenshot({path: `${out}/2b-named.png`});
  await page.keyboard.press('Enter');
  await setup.waitFor({state: 'detached'});
  const opened = await page.evaluate(async () => {
    const {state} = await import('/src/app.ts');
    const p = state.projects.find((x) => x.id === state.selected);
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const status = await invoke('kitchen_status', {id: p.id});
    return {name: p.name, folder: p.folder, projects: state.projects.length, agents: status.agents.map((a) => a.role), beads: await invoke('beads_list', {id: p.id})};
  });
  assert.deepEqual(opened, {name: 'Garden plan 2027', folder: '/Users/me/Projects/Garden-plan-2027', projects: 1, agents: ['sous'], beads: []}, 'a new project starts empty');
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.screenshot({path: `${out}/3-new-project-board.png`});
  assert.deepEqual(await names('?update=none'), seeded, 'a first run leaves the default mock as it was');
  assert.deepEqual(errors, []);
  console.log('PASS first run: host, setup, name a project, empty project in a new folder');
} finally {
  await browser.close();
}
