// Headless check of everyone's Macs in the agents panel, as the host and as an invited person see
// them, and of Settings' Macs your projects see.
//   python3 scripts/check-ui.py -- node dev/memberMacs.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&signedin&relay=up&membermacs${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  };
  /** A poll can redraw what is being pictured, which takes its element out of the page: again then. */
  const shot = async (what, path, tries = 5) => {
    try { await what.screenshot({ path }); } catch (e) {
      if (tries <= 1 || !/not attached/.test(e.message)) throw e;
      await shot(what, path, tries - 1);
    }
  };
  /** The panel's people and their Macs, in order, each Mac as its name and what its row says. */
  const tree = () => page.locator('.panel ul.agents').first().evaluate((ul) => [...ul.children].flatMap((li) => {
    if (li.matches('.owner-head')) return [`# ${li.querySelector('.owner-name').textContent}`];
    if (!li.matches('.mac-head')) return [];
    const says = [li.querySelector('.mac-role')?.textContent, li.querySelector('.agent-counts')?.getAttribute('aria-label'), li.querySelector('.mac-none')?.textContent];
    return [[li.querySelector('.name').textContent, ...says.filter(Boolean)].join(' | ')];
  }));
  const LONG = "Priya's MacBook Pro with a name long enough to be cut";
  const priya = [`${LONG} | 2 working, 0 idle, 1 waiting`, 'Render Mini | Runs CI | No agents', 'Old iMac | Agents unknown'];
  /** Nothing in the panel runs past its edge, and each Mac's row says all it has to beside its name. */
  const fits = async () => {
    const spills = await page.locator('.panel .mac-head').evaluateAll((rows) => rows.flatMap((r) => {
      const box = r.getBoundingClientRect();
      return [...r.children].filter((c) => c.getBoundingClientRect().right > box.right + 0.5).map((c) => `${r.textContent}: ${c.className}`);
    }));
    assert.deepEqual(spills, []);
  };

  await open('');
  await page.locator('.panel .shared-mac', { hasText: 'Old iMac' }).waitFor();
  const host = await tree();
  await shot(page.locator('.panel'), `${out}/member-macs-1-host.png`);
  assert.match(host[1], /^This Mac \| /, 'the project\'s agents are under this Mac');
  assert.match(host[2], /^Sunroom iMac \| /, 'then the Macs listed with their agents');
  assert.deepEqual(host.slice(3, 5), ['Attic iMac | 1 working, 1 idle', 'Bravo | Runs CI']);
  const at = host.indexOf('# Priya Nair');
  assert.deepEqual(host.slice(at), ['# Priya Nair', ...priya, '# Sam Ortiz', "Sam's MacBook | No agents"]);
  await fits();

  // A person's Macs fold with them, and their counts stay.
  const head = page.locator('.panel .owner-head', { hasText: 'Priya Nair' });
  await head.locator('.fold-caret').click();
  await page.locator('.panel .shared-mac', { hasText: 'Old iMac' }).waitFor({ state: 'detached' });
  assert.equal(await head.locator('.agent-counts').getAttribute('aria-label'), '2 working, 0 idle, 1 waiting');
  await head.locator('.fold-caret').click();

  await open('&mode=guest');
  await page.locator('.panel .shared-mac', { hasText: 'Old iMac' }).waitFor();
  // An agent whose task is blocked turns red once the tasks are read, just after the first draw.
  await page.locator('.panel .mac-head', { hasText: 'Studio' }).getByRole('img', { name: '2 need you' }).waitFor();
  const guest = await tree();
  await shot(page.locator('.panel'), `${out}/member-macs-2-guest.png`);
  assert.equal(guest[1], "Sam's MacBook | No agents", 'the viewer\'s own Mac comes first');
  assert.equal(guest[2], '# Marlow');
  assert.equal(guest[3], 'Studio | 3 working, 3 idle, 1 waiting, 2 need you', 'its agents in every project');
  assert.deepEqual(guest.slice(4, 6), ['Attic iMac | 1 working, 1 idle', 'Bravo | Runs CI']);
  assert.deepEqual(guest.slice(-4), ['# Priya Nair', ...priya]);
  await fits();

  // Someone who only joined projects has no Settings: their list is in a dialog.
  await page.locator('.account-row').first().click();
  await page.getByRole('menuitem', { name: 'Your Macs' }).click();
  const dialog = page.getByRole('dialog', { name: 'Macs your projects see' });
  await dialog.getByLabel("Mac's name").fill('Alpha');
  await dialog.getByRole('button', { name: 'List this Mac' }).click();
  await dialog.locator('li', { hasText: 'Alpha' }).waitFor();
  await shot(dialog, `${out}/member-macs-4-dialog.png`);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });

  await page.setViewportSize({ width: 1000, height: 1000 });
  await fits();
  await page.setViewportSize({ width: 1280, height: 1000 });

  // A project without agents says so above everyone's Macs, whose agents all count with their person.
  await open('&mode=guest&guestagentless');
  await page.locator('.panel .shared-mac', { hasText: 'Old iMac' }).waitFor();
  const empty = await tree();
  await shot(page.locator('.panel'), `${out}/member-macs-5-guest-no-agents.png`);
  assert.deepEqual(empty.slice(2, 4), ['# Marlow', 'Studio | 4 working, 3 idle, 2 waiting']);
  assert.equal(await page.locator('.panel .owner-head', { hasText: 'Marlow' }).locator('.agent-counts').getAttribute('aria-label'), '5 working, 4 idle, 2 waiting');
  const note = await page.locator('.panel .no-agents').boundingBox();
  assert.ok(note.y < (await page.locator('.panel .owner-head').first().boundingBox()).y, 'the note comes first');
  await fits();

  await open('');
  await openSettings(page);
  const section = page.locator('.listed-macs-section');
  await section.scrollIntoViewIfNeeded();
  await section.locator('li', { hasText: 'Bravo' }).waitFor();
  await section.getByRole('button', { name: 'List this Mac' }).click();
  await section.getByText("Type the Mac's name.").waitFor();
  await section.getByLabel("Mac's name").fill('Alpha');
  await section.getByRole('button', { name: 'List this Mac' }).click();
  await section.locator('li', { hasText: 'Alpha' }).waitFor();
  assert.equal(await section.getByLabel("Mac's name").inputValue(), '');
  assert.deepEqual(await section.locator('li strong').allTextContents(), ['Bravo', 'Alpha']);
  assert.equal(await section.locator('li .mac-role').count(), 1);
  await shot(section, `${out}/member-macs-3-settings.png`);
  await section.getByRole('button', { name: 'Remove Bravo' }).click();
  await section.locator('li', { hasText: 'Bravo' }).waitFor({ state: 'detached' });

  assert.deepEqual(errors, []);
  console.log("Everyone's Macs: ok");
} finally {
  await browser.close();
}
