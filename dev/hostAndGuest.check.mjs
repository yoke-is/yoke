// Headless check: a Mac with projects of its own opens an invite, joins, works in both, and leaves.
//   python3 scripts/check-ui.py -- node dev/hostAndGuest.check.mjs OUT_DIR [chromium|webkit]
// Mock: ?invite=1 opens it with the invite; the room's host shares a project named by ?project.
import { mkdir, readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { openProjectMenu } from './projectMenu.mjs';
import { closeReplies, openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
await mkdir(out, { recursive: true });
const rust = await readFile('src-tauri/src/lib.rs', 'utf8');
const listed = rust.match(/const GUEST_SAFE: &\[&str\] = &\[([\s\S]*?)\n\];/)[1].replace(/\/\/.*/g, '');
const guestSafe = new Set([...listed.matchAll(/"(\w+)"/g)].map((m) => m[1]));
const ROOM = 'a'.repeat(32);

const browser = await (kind === 'webkit' ? webkit : chromium).launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['invite', '1'], ['access', 'owner'], ['project', 'Launch'], ['signedin', '1'], ['relay', 'up'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // Every command the window asks for from here on.
  await page.evaluate(() => {
    const core = window.__TAURI_INTERNALS__;
    const { invoke } = core;
    window.__asked = [];
    core.invoke = (cmd, args, options) => (window.__asked.push([cmd, JSON.stringify(args ?? {})]), invoke(cmd, args, options));
  });
  const side = page.getByRole('navigation', { name: 'Projects' });
  const openProjects = () => openProjectMenu(page);
  const names = async () => (await openProjects(), side.locator('.projects .name').allTextContents());
  const title = (name) => page.locator('.app-bar h1', { hasText: name }).waitFor();
  const open = async (name) => {
    await openProjects();
    await side.locator('.proj', { has: page.locator('.name', { hasText: name }) }).click();
    await title(name);
  };
  const shot = (name) => page.screenshot({ path: `${out}/${kind}-${name}.png` });
  const own = await names();
  assert.ok(own.length > 1, 'this Mac has projects of its own');

  await page.getByRole('heading', { name: 'Join with a link' }).waitFor();
  assert.ok((await page.locator('main textarea[name=link]').inputValue()).startsWith('yoke://join/'), 'the link is filled in');
  assert.equal(await page.locator('.toast').count(), 0);
  await shot('1-opened');
  await page.getByRole('button', { name: 'Join', exact: true }).click();
  await title('Launch');
  // The project just joined is open, so the menu lists it first.
  assert.equal((await names())[0], 'Launch');
  await (await openReplies(page, 'app is writing it now')).getByText('app is writing it now').waitFor();
  await shot('2-joined');
  await closeReplies(page);

  const box = page.getByRole('textbox', { name: 'Message', exact: true });
  await box.fill('I can write the launch page with you');
  await page.keyboard.press('Enter');
  await page.locator('.thread .msg.me', { hasText: 'I can write the launch page with you' }).waitFor();
  await page.locator('.side').getByRole('button', { name: 'Invite people', exact: true }).click();
  const sharing = page.getByRole('dialog', { name: 'Share the Launch project' });
  await sharing.getByRole('button', { name: 'Copy invite link' }).waitFor();
  await sharing.getByRole('button', { name: 'Close', exact: true }).click();
  // An admitted Owner adds agents through the host's app; the command scan below covers what it asks for.
  await page.locator('.panel-add-agent').click();
  await page.getByText('Add one on the Mac that runs Launch instead', { exact: true }).click();
  const hire = page.getByRole('form', { name: 'New agent' });
  await hire.getByRole('button', { name: 'Add', exact: true }).click();
  await hire.getByText(/^Added .* on DROdio.s Mac/).waitFor();
  await page.keyboard.press('Escape');
  await hire.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.app-bar, aside.panel').getByRole('button', { name: 'Terminal', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Ship', exact: true }).click();
  await page.locator('main').getByText('Deploy settings for this project are on DROdio’s Mac.').waitFor();
  await page.getByRole('button', { name: 'Use', exact: true }).click();
  await page.locator('main').getByText('Shipped products for this project are listed on DROdio’s Mac.').waitFor();
  await page.getByRole('button', { name: 'Discuss', exact: true }).click();
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.getByText('Pick a launch day').waitFor();
  await shot('3-board');

  await open('Yoke');
  await page.getByRole('button', { name: 'Invite people' }).first().waitFor();
  await shot('4-own');
  await open('Launch');
  await page.locator('.view-toggle button[aria-label="Discuss"]').click();

  const asked = await page.evaluate(() => window.__asked);
  // Tauri's own event calls never reach the backend's guest check, and here the mock makes them: it stands in for
  // the backend, which announces a changed thread by its project's id.
  const refused = asked.filter(([cmd, args]) => args.includes(ROOM) && !cmd.startsWith('plugin:event|') && !guestSafe.has(cmd)).map(([cmd]) => cmd);
  assert.deepEqual([...new Set(refused)], [], 'the backend would refuse these for the joined project');

  await page.getByRole('button', { name: 'Leave project…' }).click();
  await page.getByRole('button', { name: 'Leave project', exact: true }).click();
  await title('Yoke');
  assert.deepEqual(await names(), own);
  await shot('5-left');
  assert.deepEqual(errors, []);
  console.log(`${kind}: ok`);
} finally {
  await browser.close();
}
