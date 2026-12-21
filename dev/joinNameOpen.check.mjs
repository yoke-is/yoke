// Headless check: someone whose account has no name is asked for one each time they open a shared
// project, can say Not now, and isn't asked once they save one; Share's People tells the project's
// creator how a member with no name came in.
//   python3 scripts/check-ui.py -- node dev/joinNameOpen.check.mjs OUT_DIR
// Mock: ?members=3&nameless&signedin=1&noname&relay=up seeds a shared project, a nameless member in
// it, and a signed-in person with no name.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['members', '3'], ['nameless', ''], ['signedin', '1'], ['noname', ''], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const { shared, other, atLaunch } = await page.evaluate(async () => {
    const { state } = await import('/src/app.ts');
    return { shared: '01SEEDLOCAL', other: state.projects.find((p) => p.id !== '01SEEDLOCAL').id, atLaunch: state.selected };
  });
  assert.equal(atLaunch, shared, 'Yoke opens on the shared project');
  const open = (id) => page.evaluate(async (id) => (await import('/src/app.ts')).select(id), id);
  const dialog = page.locator('dialog.join-name');
  // The project open at launch asks once its room is read, with nothing picked.
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Not now' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.waitForTimeout(500);
  assert.equal(await dialog.count(), 0, 'asked once for this open');
  await open(other);
  await page.waitForTimeout(300);
  assert.equal(await dialog.count(), 0, 'a project shared with no one asks nothing');
  await open(shared);
  await dialog.waitFor();
  assert.equal(await dialog.locator('h2').textContent(), 'Add your name');
  await dialog.screenshot({ path: `${out}/${tag}-asked.png` });
  await dialog.getByRole('button', { name: 'Not now' }).click();
  await dialog.waitFor({ state: 'detached' });
  await open(other);
  await open(shared);
  await dialog.waitFor();
  await dialog.locator('input[name=name]').fill('Dana Reyes');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.waitFor({ state: 'detached' });
  await open(other);
  await open(shared);
  await page.waitForTimeout(300);
  assert.equal(await dialog.count(), 0, 'not asked again once there is a name');
  await page.locator('.side button.people-invite').click();
  const share = page.getByRole('dialog', { name: /^Share the .+ project$/ });
  const row = share.locator('.share-person', { hasText: 'Someone with no name' });
  await row.waitFor();
  assert.match(await row.locator('.share-person-came').textContent(), /^Joined by email invite on \w{3} \d{1,2}$/);
  assert.equal(await share.locator('.share-person-came').count(), 1, 'only beside the person with no name');
  await row.screenshot({ path: `${out}/${tag}-people-row.png` });
  await share.screenshot({ path: `${out}/${tag}-share.png` });
  assert.deepEqual(errors, []);
  console.log('asked on open, Not now, saved; creator sees how they came in');
} finally {
  await browser.close();
}
