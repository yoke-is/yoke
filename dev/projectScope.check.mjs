// Headless check that People, Library and Memory follow the selected project and name it, with two
// local projects in the mock: Yoke (Priya and Sam in its room, Ana's agent) and DROdio (nobody invited).
//   python3 scripts/check-ui.py -- node dev/projectScope.check.mjs OUT_DIR
// With SHOT_TAG=before (check-ui's --base run) it only records what each page shows.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const strict = tag !== 'before';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?people&shared&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.locator('nav.side');
  const openProjects = async () => { if (!(await page.locator('nav.side .project-menu').count())) await page.locator('nav.side .project-switch').click(); };
  const project = async (name) => (await openProjects(), side.locator('button.proj', { hasText: name }).first().click());
  const crumb = () => page.locator('header.app-bar .page-breadcrumb').innerText().then((t) => t.replace(/\s+/g, ' ').trim());
  const seen = {};

  // People, from Yoke, then with DROdio picked in the sidebar.
  await project('Yoke');
  await side.getByRole('button', { name: 'People', exact: true }).click();
  await page.locator('main.directory section.dir-person', { hasText: 'Priya Nair' }).waitFor();
  const people = () => page.locator('main.directory section.dir-person').evaluateAll((ss) => ss.map((s) => s.getAttribute('aria-label')));
  const roles = () => page.locator('main.directory .dir-roles li').allInnerTexts();
  seen.peopleYoke = { crumb: await crumb(), people: await people(), roles: await roles() };
  await page.screenshot({ path: `${out}/${tag}-1-people-yoke.png` });
  await project('DROdio');
  await page.waitForTimeout(300);
  seen.peopleDrodio = { stillPeople: await page.locator('main.directory').count() > 0 };
  if (seen.peopleDrodio.stillPeople) Object.assign(seen.peopleDrodio, { crumb: await crumb(), people: await people(), roles: await roles() });
  await page.screenshot({ path: `${out}/${tag}-2-people-drodio.png` });

  // Library: what's added in Yoke stays in Yoke's.
  await project('Yoke');
  await side.getByRole('button', { name: 'Library', exact: true }).click();
  await page.locator('main.library').waitFor();
  await page.getByRole('button', { name: 'Paste content' }).click();
  await page.getByLabel('Title').fill('Yoke-only notes');
  await page.getByLabel('Content to add').fill('Only in the Yoke project.');
  await page.getByRole('button', { name: 'Add to Library' }).click();
  await page.locator('.lib-item', { hasText: 'Yoke-only notes' }).waitFor();
  seen.libraryYoke = { crumb: await crumb(), items: await page.locator('main.library .lib-item').count() };
  await page.screenshot({ path: `${out}/${tag}-3-library-yoke.png` });
  await project('DROdio');
  await page.locator('main.library .lib-note', { hasText: 'Nothing here yet' }).waitFor();
  seen.libraryDrodio = { crumb: await crumb(), items: await page.locator('main.library .lib-item').count() };
  await page.screenshot({ path: `${out}/${tag}-4-library-drodio.png` });

  // Memory, in each project.
  await side.getByRole('button', { name: 'Memory', exact: true }).click();
  await page.locator('main.memory').waitFor();
  seen.memoryDrodio = { crumb: await crumb() };
  await page.screenshot({ path: `${out}/${tag}-5-memory-drodio.png` });
  await project('Yoke');
  await page.locator('main.memory').waitFor();
  seen.memoryYoke = { crumb: await crumb() };
  await page.screenshot({ path: `${out}/${tag}-6-memory-yoke.png` });

  console.log(tag, JSON.stringify(seen, null, 1));
  assert.deepEqual(errors, []);
  if (strict) {
    assert.equal(seen.peopleYoke.crumb, 'Yoke › Yoke › People');
    assert.deepEqual(seen.peopleYoke.people, ['Me', 'Ana Lee', 'Priya Nair', 'Sam Ortiz']);
    assert.ok(seen.peopleYoke.roles.every((r) => r.includes(' in Yoke: ')), `only Yoke's roles: ${seen.peopleYoke.roles}`);
    assert.ok(seen.peopleDrodio.stillPeople, 'picking another project keeps People open');
    assert.equal(seen.peopleDrodio.crumb, 'Yoke › DROdio › People');
    assert.deepEqual(seen.peopleDrodio.people, ['Me']);
    assert.deepEqual(seen.peopleDrodio.roles, ['Owner in DROdio: runs the project from this Mac and approves what ships']);
    assert.equal(seen.libraryYoke.crumb, 'Yoke › Yoke › Library');
    assert.equal(seen.libraryDrodio.crumb, 'Yoke › DROdio › Library');
    assert.equal(seen.libraryDrodio.items, 0);
    assert.equal(seen.memoryDrodio.crumb, 'Yoke › DROdio › Memory');
    assert.equal(seen.memoryYoke.crumb, 'Yoke › Yoke › Memory');
  }
} finally {
  await browser.close();
}
