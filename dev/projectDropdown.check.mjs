// Headless check of the project menu and its Browse all window with six projects: the menu lists
// three and any that needs the person, never scrolls at that size, and works from the keyboard;
// the window finds, renames and opens any of them. Also folded, on a short window, and with twenty
// projects that all need the person.
//   python3 scripts/check-ui.py -- node dev/projectDropdown.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const made = (names) => names.map(([name, subtitle], i) => ({ id: `01MENU${i}`, name, subtitle, folder: `/Users/me/code/p${i}`, kitchen: { host: 'local', name: `p${i}` } }));
const six = made([['Yoke', 'Building Yoke'], ['Recipes', 'A cookbook the family can edit'], ['Neighborhood Market and Garden', 'Local listings, opening in January'], ['Field notes'], ['Photo booth', 'Before and after pictures'], ['Site', 'yoke.is']]);
const at = Date.now() - 3_600_000;
const thread = (id, n) => [{ type: 'sent', id: 'ask', at, text: 'What is left?', to: id, label: 'AD' }, ...Array.from({ length: n }, (_, i) => ({ type: 'posted', id: `post${i}`, at: at + i + 1, file: `${i}.md`, text: `Update ${i}` }))];
const news = [0, 3, 12, 4, 25, 0];

const browser = await chromium.launch({ headless: true });
const errors = [];
async function open(projects, viewport, counts = []) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(({ projects, threads, read }) => {
    if (localStorage.getItem('yoke.inbox.read')) return;
    localStorage.setItem('yoke-mock-projects', JSON.stringify(projects));
    for (const [id, events] of threads) localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events));
    localStorage.setItem('yoke.inbox.read', JSON.stringify({ host: read }));
  }, { projects, threads: projects.map((p, i) => [p.id, thread(p.id, counts[i] ?? 0)]), read: Object.fromEntries(projects.flatMap(({ id }) => [[id, { k: 'sent|ask', n: 0 }]])) });
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&calm`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // The mock's own tasks make every project need the person: these projects have none.
  await page.evaluate(async () => {
    const internals = window.__TAURI_INTERNALS__, invoke = internals.invoke;
    internals.invoke = (cmd, args, options) => (cmd === 'beads_list' ? Promise.resolve({ version: 'none', beads: [] }) : invoke(cmd, args, options));
    const [{ state, render }, { loadBeadIds }] = await Promise.all([import('/src/app.ts'), import('/src/chat.ts')]);
    await Promise.all(state.projects.map((p) => loadBeadIds(p.id)));
    render();
  });
  const side = page.locator('nav.side'), menu = side.locator('.project-menu'), trigger = side.locator('.project-switch'), win = page.locator('dialog.project-browser');
  return { page, side, menu, trigger, win, focused: () => page.evaluate(() => document.activeElement?.querySelector('.name-text, .label')?.textContent ?? document.activeElement?.getAttribute('aria-label')) };
}
const listed = (root) => root.locator('.proj .name-text').allInnerTexts();
// Every row on one or two lines, nothing outside the menu, and the menu on screen.
const fits = (menu) => menu.evaluate((el) => {
  const m = el.getBoundingClientRect(), list = el.querySelector('.projects');
  return {
    onScreen: m.bottom <= innerHeight,
    scrolls: list.scrollHeight > list.clientHeight + 1,
    tall: [...el.querySelectorAll('.proj, .menu-act')].filter((r) => r.getBoundingClientRect().height > 54).map((r) => r.textContent),
    outside: [...el.querySelectorAll('.unread-badge, .mention-badge, .tick')].filter((b) => b.getBoundingClientRect().right > m.right).length,
    actions: [...el.querySelectorAll('.menu-act')].every((b) => b.getBoundingClientRect().bottom <= m.bottom),
  };
});
const good = { onScreen: true, scrolls: false, tall: [], outside: 0, actions: true };

async function six1280() {
  const { page, side, menu, trigger, win, focused } = await open(six, { width: 1280, height: 860 }, news);
  await trigger.click();
  await menu.locator('.browse .unread-badge').waitFor();
  assert.deepEqual(await listed(menu), ['Yoke', 'Recipes', 'Neighborhood Market and Garden']);
  assert.deepEqual(await fits(menu), good);
  // Browse all counts exactly the ones not listed.
  assert.equal(await menu.locator('.browse .unread-badge').innerText(), '29');
  await page.screenshot({ path: `${out}/1-menu.png`, clip: { x: 0, y: 0, width: 460, height: 460 } });

  // From the keyboard: up from the first row is the last, and Return opens what has the focus.
  assert.equal(await focused(), 'Yoke');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focused(), 'New project');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focused(), 'Rename Yoke…');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focused(), 'Browse all');
  await page.keyboard.press('Enter');
  await win.waitFor();
  assert.equal(await menu.count(), 0, 'the menu closes under the window');
  assert.deepEqual(await listed(win), six.map((p) => p.name));
  await win.locator('li').nth(3).hover();
  await page.screenshot({ path: `${out}/2-browse.png` });
  await page.keyboard.type('pictures');
  assert.deepEqual(await listed(win), ['Photo booth']);
  await page.keyboard.press('Escape');
  await win.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'project-switch', 'Escape gives the focus back');

  // Opened from the window, it is first in the menu the next time, and the last one second.
  await page.keyboard.press('Enter');
  await menu.locator('.browse').click();
  await page.keyboard.type('photo');
  await page.keyboard.press('Enter');
  await win.waitFor({ state: 'detached' });
  assert.equal(await trigger.locator('.name-text').innerText(), 'Photo booth');
  await trigger.click();
  assert.deepEqual(await listed(menu), ['Photo booth', 'Yoke', 'Recipes']);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });

  // Rename in the menu opens the window on the current project's form.
  await trigger.click();
  await menu.getByRole('button', { name: 'Rename Photo booth…' }).click();
  await win.getByLabel('Project name').waitFor();
  assert.equal(await win.getByLabel('Project name').inputValue(), 'Photo booth');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await win.waitFor({ state: 'detached' });

  // Rename in the window.
  await trigger.click();
  await menu.locator('.browse').click();
  await win.locator('li', { hasText: 'Field notes' }).hover();
  await win.getByRole('button', { name: 'Rename Field notes' }).click();
  await win.getByLabel('Project name').fill('Field journal');
  await win.getByLabel('Project subtitle').fill('Walks and birds');
  await page.screenshot({ path: `${out}/3-rename.png` });
  await page.keyboard.press('Escape');
  assert.equal(await win.locator('form.rename').count(), 0, 'Escape leaves the form');
  assert.equal(await win.count(), 1, 'and not the window');
  await page.keyboard.press('F2');
  await win.getByLabel('Project name').fill('Field journal');
  await win.getByLabel('Project subtitle').fill('Walks and birds');
  await page.keyboard.press('Enter');
  await win.locator('.proj', { hasText: 'Field journal' }).waitFor();
  assert.equal(await win.locator('.proj', { hasText: 'Field journal' }).locator('.sub').innerText(), 'Walks and birds');
  // One that fails says why in the window, which covers the page's own line.
  await page.evaluate(() => {
    const internals = window.__TAURI_INTERNALS__, invoke = internals.invoke;
    internals.invoke = (cmd, ...rest) => (cmd === 'rename_project' ? Promise.reject({ kind: 'invalid', message: 'The name could not be saved: the disk is full.' }) : invoke(cmd, ...rest));
  });
  await win.locator('.proj', { hasText: 'Field journal' }).focus();
  await page.keyboard.press('F2');
  await win.getByLabel('Project name').fill('Field diary');
  await page.keyboard.press('Enter');
  const why = win.getByText('The name could not be saved: the disk is full.');
  await why.waitFor();
  assert.ok(await why.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }), 'the reason is on top');
  await page.screenshot({ path: `${out}/3-rename-failed.png` });
  await win.getByRole('button', { name: 'Close' }).click();

  // A press elsewhere closes the menu, whichever button it was.
  for (const opts of [{}, { button: 'right' }, { modifiers: ['Control'] }, { button: 'middle' }]) {
    await trigger.click();
    await menu.waitFor();
    await page.locator('main').first().click({ position: { x: 400, y: 300 }, ...opts });
    await menu.waitFor({ state: 'detached', timeout: 2000 }).catch(() => assert.fail(`a press outside left the menu open: ${JSON.stringify(opts)}`));
  }
  // A click on another sidebar row does what it says and closes the menu.
  await trigger.click();
  await side.locator('button.add', { hasText: 'Inbox' }).click();
  await side.locator('button.add[aria-current="page"]', { hasText: 'Inbox' }).waitFor();
  assert.equal(await menu.count(), 0, 'closed by the click on the Inbox');
  await trigger.click();
  await menu.getByRole('button', { name: 'New project' }).click();
  await page.locator('.add-form').waitFor();
  assert.equal(await menu.count(), 0, 'closed after New project');
  await page.close();
}

async function folded() {
  const { page, side, win } = await open(six, { width: 1280, height: 860 }, news);
  await page.getByRole('button', { name: 'Collapse the sidebar' }).click();
  await side.locator('.browse .rail-dot').waitFor();
  assert.equal(await side.locator('.proj').count(), 3);
  await page.screenshot({ path: `${out}/4-folded.png`, clip: { x: 0, y: 0, width: 300, height: 400 } });
  await side.locator('.browse').click();
  await win.waitFor();
  await page.keyboard.press('Escape');
  await win.waitFor({ state: 'detached' });
  assert.ok(await page.evaluate(() => document.activeElement?.matches('.browse')), 'Escape gives the focus back to Browse all');
  await page.close();
}

async function small() {
  const { page, menu, trigger, win } = await open(six, { width: 760, height: 520 }, news);
  await trigger.click();
  await menu.locator('.browse .unread-badge').waitFor();
  assert.deepEqual(await fits(menu), good);
  await page.screenshot({ path: `${out}/5-small-menu.png` });
  // A long name is cut short in the Rename row, which stays one line inside the menu.
  await menu.locator('.proj', { hasText: 'Neighborhood Market' }).click();
  await trigger.click();
  const rename = menu.locator('.rename-proj');
  assert.equal(await rename.innerText(), 'Rename Neighborhood Market and Garden…');
  assert.deepEqual(await fits(menu), good);
  const [row, one] = [await rename.boundingBox(), await menu.locator('.add-proj').boundingBox()];
  assert.ok(row.height <= one.height + 1 && row.x + row.width <= one.x + one.width + 1, `the Rename row fits: ${JSON.stringify([row, one])}`);
  await page.screenshot({ path: `${out}/5-small-menu-long.png` });
  const clear = await menu.locator('.browse').evaluate((row) => {
    const words = document.createRange();
    words.selectNodeContents(row.querySelector('.label'));
    return row.querySelector('.unread-badge').getBoundingClientRect().left - words.getBoundingClientRect().right;
  });
  assert.ok(clear >= 0, `the count covers ${-clear}px of Browse all`);
  await menu.locator('.browse').click();
  await win.waitFor();
  const box = await win.boundingBox();
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 760 && box.y + box.height <= 520, `the window fits: ${JSON.stringify(box)}`);
  await page.screenshot({ path: `${out}/6-small-browse.png` });
  await page.close();
}

async function allNeedYou() {
  const { page, menu, trigger } = await open(made(Array.from({ length: 20 }, (_, i) => [`Project ${i + 1}`, 'Waiting'])), { width: 1280, height: 860 });
  await page.evaluate(async () => {
    const { state, render } = await import('/src/app.ts');
    for (const p of state.projects) state.status.set(p.id, { kind: 'unreachable', message: 'This Mac is not answering' });
    render();
  });
  await trigger.click();
  await menu.waitFor();
  const red = await menu.locator('.proj .mono.red').count();
  const shape = await fits(menu);
  console.log('twenty', JSON.stringify({ red, listed: (await listed(menu)).length, ...shape }));
  await page.screenshot({ path: `${out}/7-twenty.png`, clip: { x: 0, y: 0, width: 460, height: 760 } });
  assert.ok(shape.onScreen && shape.actions, 'Browse all, Rename and New project stay in sight');
  await page.close();
}

try {
  const runs = await Promise.allSettled([six1280(), folded(), small(), allNeedYou()]);
  for (const r of runs) if (r.status === 'rejected') console.log(String(r.reason?.stack ?? r.reason).slice(0, 900));
  assert.ok(runs.every((r) => r.status === 'fulfilled'), 'a part failed');
  assert.deepEqual(errors, []);
  console.log('projectDropdown: ok');
} finally {
  await browser.close();
}
