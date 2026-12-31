// Headless check: a Mac that only joined a project (as a Collaborator) has Add project, sets itself
// up to host, and adds a local folder project next to the one it joined.
//   python3 scripts/check-ui.py -- node dev/joinedAddProject.check.mjs OUT_DIR [chromium|webkit]
// Mock: ?mode=guest is a guest-only Mac in a room named by ?project; its choose_host makes it host too.
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
await mkdir(out, { recursive: true });
const browser = await (kind === 'webkit' ? webkit : chromium).launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['mode', 'guest'], ['access', 'collaborator'], ['project', 'Launch'], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.getByRole('navigation', { name: 'Projects' });
  const openProjects = () => openProjectMenu(page);
  const names = async () => (await openProjects(), side.locator('.projects .name').allTextContents());
  const shot = (name) => page.screenshot({ path: `${out}/${kind}-${process.env.SHOT_TAG ? `${process.env.SHOT_TAG}-` : ''}${name}.png` });
  await page.locator('.app-bar h1', { hasText: 'Launch' }).waitFor();
  assert.deepEqual(await names(), ['Launch'], 'this Mac only joined Launch');

  await openProjects();
  const add = side.getByRole('button', { name: 'Add project' });
  await add.waitFor();
  await shot('1-joined-only');
  await add.click();
  await page.getByText("You don't need agents to make one. The project you joined stays in Projects.").waitFor();
  await shot('2-add-project');
  await page.getByRole('button', { name: 'Start a project' }).click();
  // Hosting opens the setup checklist, which ends at opening a local folder (the mock picks new-thing).
  const choose = page.getByRole('button', { name: /Choose a folder and open its lead agent/ });
  await choose.waitFor();
  await shot('3-host-setup');
  await choose.click();
  await page.locator('.app-bar h1', { hasText: 'new-thing' }).waitFor();
  assert.deepEqual((await names()).sort(), ['Launch', 'new-thing'], 'the folder project sits beside the joined one');
  await shot('4-folder-project');

  // From now on Add project is a host's own form.
  await openProjects();
  await side.getByRole('button', { name: 'Add project' }).click();
  // A new project needs only its name; its folder is made under ~/Projects.
  await page.locator('main input[name=name]').fill('Mary notes');
  assert.equal(await page.locator('main input[name=folder]').isVisible(), false, 'no Folder field until asked for');
  assert.equal(await page.locator('main input[name=host]').isVisible(), false, 'no Host field until asked for');
  await shot('5-add-form');
  await page.locator('main').getByRole('button', { name: 'Add project', exact: true }).click();
  await page.locator('.app-bar h1', { hasText: 'Mary notes' }).waitFor();
  assert.deepEqual((await names()).sort(), ['Launch', 'Mary notes', 'new-thing']);
  await shot('6-added');
  await openProjects();
  await side.locator('.proj', { has: page.locator('.name', { hasText: 'Launch' }) }).click();
  await page.locator('.app-bar h1', { hasText: 'Launch' }).waitFor();
  assert.ok((await page.locator('.app-bar .meta').textContent()).includes("You're Sam"), 'still a guest in Launch');
  await shot('7-still-joined');
  assert.deepEqual(errors, []);
  console.log(`${kind}: a joined-only Mac added a local project and kept the joined one`);
} finally {
  await browser.close();
}
