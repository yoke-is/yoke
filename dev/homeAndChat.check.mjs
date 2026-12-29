// python3 scripts/check-ui.py --timeout 300 --base origin/main -- node dev/homeAndChat.check.mjs OUT_DIR
// From every page, the Yoke logo and the sidebar's Chat row each open the current project's chat, by
// mouse and by keyboard, with the sidebar open and folded (where Chat's icon stands in for the logo).
// The page left is marked, and so is Chat once back. Also an invited Collaborator's window, an open
// sketch, and the narrowest sidebar.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const out = process.argv[2];
assert.ok(out && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
const errors = [];

async function open(query) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(5000);
  // The mock's first read of the local beads file is refused by the page's own access rules.
  page.on('pageerror', (e) => { if (!/beads\.local\.json.*access control/.test(e.message)) errors.push(e.message); });
  await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`, { timeout: 30000 });
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 30000 });
  return page;
}

const side = (page) => page.locator('nav.side');
const row = (page, name) => side(page).locator('button.add', { hasText: name });
// Pointed at or focused, its name also holds the shortcut drawn beside it.
const chatRow = (page) => side(page).getByRole('button', { name: /^Chat/ });
const logo = (page) => side(page).getByRole('button', { name: /^Yoke: Open .+'s chat$/ });
const tab = (page, name) => page.locator('.view-toggle button', { hasText: name });

// Each page is opened by its own control, as a person does: its name, how, what draws it, its marked control.
const pages = [
  ['Board', (p) => tab(p, 'Build').click(), 'main.board', (p) => tab(p, 'Build'), 'aria-pressed', 'true'],
  ['Ship', (p) => tab(p, 'Ship').click(), 'main:not(.chat):not(.board)', (p) => tab(p, 'Ship'), 'aria-pressed', 'true'],
  ['Use', (p) => tab(p, 'Use').click(), 'main:not(.chat):not(.board)', (p) => tab(p, 'Use'), 'aria-pressed', 'true'],
  ['Inbox', (p) => row(p, 'Inbox').click(), 'main:not(.chat):not(.board)', (p) => row(p, 'Inbox'), 'aria-current', 'page'],
  ['Settings', (p) => p.keyboard.press('Meta+Comma'), 'main:not(.chat):not(.board)', (p) => p.locator('.page-breadcrumb button', { hasText: 'Settings' }), 'aria-current', 'page'],
  ['Catch up', (p) => row(p, 'Catch up').click(), 'main:not(.chat):not(.board)', (p) => row(p, 'Catch up'), 'aria-current', 'page'],
  ['People', (p) => row(p, 'People').click(), 'main:not(.chat):not(.board)', (p) => row(p, 'People'), 'aria-current', 'page'],
  ['Library', (p) => row(p, 'Library').click(), 'main.library', (p) => row(p, 'Library'), 'aria-current', 'page'],
  ['Memory', (p) => row(p, 'Memory').click(), 'main.memory', (p) => row(p, 'Memory'), 'aria-current', 'page'],
];

/** Where `control` is, asked again when a redraw replaced it between finding and measuring it. */
async function boxOf(control) {
  for (let i = 0; i < 20; i++) {
    const box = await control.boundingBox();
    if (box) return box;
  }
  return assert.fail(`${control} is never on screen`);
}

async function chatShows(page, project, how) {
  await page.locator('main.chat').waitFor().catch(() => assert.fail(`${how}: the chat didn't open`));
  const at = await page.evaluate(async () => (await import('/src/app.ts')).selectedProject().name);
  assert.equal(at, project, `${how}: the current project's chat`);
  await side(page).locator('button.add[aria-current="page"]', { hasText: 'Chat' }).waitFor().catch(() => assert.fail(`${how}: Chat isn't marked`));
  assert.equal(await side(page).locator('[aria-current="page"]').count(), 1, `${how}: only Chat is marked in the sidebar`);
}

try {
  const page = await open('signedin=1&silent=1&update=none');
  const project = await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    // Not the first project, nor one named Yoke, so home can't be mistaken for either.
    app.select('01SEEDREMOTEREPO');
    app.setView('chat');
    return app.selectedProject().name;
  });
  assert.equal(project, 'Site');
  await page.locator('main.chat').waitFor();
  await page.screenshot({ path: join(out, `${tag}-chat.png`) });
  let walked = 0;
  for (const folded of [false, true]) {
    if (folded) {
      await side(page).locator('.side-toggle').click();
      await page.locator('nav.side.collapsed').waitFor();
    }
    for (const [name, go, main, mark, attr, value] of pages) {
      for (const [what, control] of folded ? [['Chat icon', chatRow]] : [['logo', logo], ['Chat row', chatRow]]) {
        for (const key of [null, 'Enter', 'Space']) {
          const how = `${name}, ${folded ? 'folded, ' : ''}${what}, ${key ?? 'click'}`;
          await go(page);
          await page.locator(main).first().waitFor();
          await page.waitForFunction(() => !document.querySelector('main.chat'));
          assert.equal(await mark(page).getAttribute(attr), value, `${how}: ${name} is marked`);
          assert.equal(await chatRow(page).getAttribute('aria-current'), null, `${how}: Chat isn't marked there`);
          const box = await boxOf(control(page));
          assert.ok(box.x >= 0 && box.y >= 0 && box.y + box.height <= 860, `${how}: in view on the left`);
          if (!key && what !== 'logo') await page.screenshot({ path: join(out, `${tag}-${folded ? 'folded-' : ''}${name.toLowerCase().replace(' ', '-')}.png`) });
          if (key) {
            await control(page).focus();
            await page.keyboard.press(key);
          } else await control(page).click();
          await chatShows(page, project, how);
          if (key) {
            const kept = await page.evaluate(() => document.activeElement?.closest('nav.side') !== null && document.activeElement?.tagName === 'BUTTON');
            assert.ok(kept, `${how}: the keyboard stays on the control pressed`);
          }
          walked++;
        }
      }
    }
  }
  console.log(`${walked} ways back to the chat`);

  // Tab reaches both, in reading order, and assistive tech reads their names and the current page.
  await side(page).locator('.side-toggle').click();
  await page.locator('nav.side:not(.collapsed)').waitFor();
  const tree = await side(page).ariaSnapshot();
  assert.match(tree, /button "Yoke: Open Site''s chat"/);
  assert.match(tree, /group "Site: Chat, Catch up, People, Library, Memory"/);
  await logo(page).focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.closest('.side-top') !== null), true, 'Tab goes on from the logo');
  await logo(page).focus();
  await page.screenshot({ path: join(out, `${tag}-logo-focus.png`), clip: { x: 0, y: 0, width: 260, height: 90 } });

  // An open sketch gives way to the chat, as Discuss's Chat does. Over the whole window it covers
  // the sidebar, so it goes back above the message box first.
  const sketch = page.locator('.discuss-views button', { hasText: 'Sketch' });
  await sketch.click();
  await page.locator('.discuss-views button[aria-pressed="true"]', { hasText: 'Sketch' }).waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: 'Collapse sketch back above the message box' }).click();
  await logo(page).click();
  await page.locator('.inline-sketch').waitFor({ state: 'hidden' });
  await page.locator('.discuss-views button[aria-pressed="true"]', { hasText: 'Chat' }).waitFor();

  // The narrowest and the widest sidebar: the logo, Search and the fold button all fit.
  for (const width of [160, 232, 400]) {
    await page.evaluate((w) => document.documentElement.style.setProperty('--side-w', `${w}px`), width);
    await page.waitForFunction((w) => Math.round(document.querySelector('nav.side').getBoundingClientRect().width) === w, width);
    const top = await boxOf(side(page).locator('.side-top'));
    const boxes = await Promise.all(['.side-home', '.command-launch', '.side-toggle'].map((s) => boxOf(side(page).locator(s))));
    boxes.reduce((left, b) => {
      assert.ok(b.x >= left - 0.5 && b.x + b.width <= top.x + top.width + 0.5, `the top fits a ${width}px sidebar`);
      return b.x + b.width;
    }, top.x);
    await page.screenshot({ path: join(out, `${tag}-side-${width}.png`), clip: { x: 0, y: 0, width, height: 420 } });
  }
  await page.close();

  // An invited Collaborator has no Memory: a window left there shows the chat, so Chat is marked.
  const guest = await open('signedin=1&silent=1&update=none&mode=guest&access=collaborator');
  const theirs = await guest.evaluate(async () => (await import('/src/app.ts')).selectedProject().name);
  await guest.evaluate(async () => (await import('/src/app.ts')).setView('memory'));
  await chatShows(guest, theirs, 'an invited Collaborator');
  // They have Catch up, which marks itself and not Chat.
  await row(guest, 'Catch up').click();
  await guest.locator('main.catch-up').waitFor();
  assert.deepEqual(await side(guest).locator('button.add[aria-current="page"] .label').allTextContents(), ['Catch up'], 'an invited Collaborator, on Catch up');
  await chatRow(guest).click();
  await chatShows(guest, theirs, 'an invited Collaborator, from Catch up');
  await tab(guest, 'Build').click();
  await guest.locator('main.board').waitFor();
  await logo(guest).click();
  await chatShows(guest, theirs, 'an invited Collaborator, from the Board');
  await guest.screenshot({ path: join(out, `${tag}-guest.png`) });
  assert.deepEqual(errors, []);
  console.log('ok home and chat');
} finally {
  await browser.close();
}
