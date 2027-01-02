// Headless check: one press on a task's row in each Inbox section, or under Only you can do on its pill, shows the real task beside the
// Inbox, which stays the page: opened at what it needs, above its description, with the message box
// in view, and its newest message one press of Chat away, in wide, narrow and phone-wide windows,
// in Chromium and WebKit. Escape closes the task alone, back on its row, and a scroll of the task
// runs its full length through a redraw.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/inboxTask.check.mjs OUT_DIR [chromium|webkit]
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const SIZES = [['wide', 1280, 900], ['narrow', 700, 800], ['phone', 390, 760]];
const HERE = '01SEEDLOCAL', OTHER = '01SEEDSHARED';
const ROWS = [
  { name: 'news', project: HERE, id: 'yoke-7k2.7', needs: true, row: (p) => p.locator("section[aria-label='Tasks that need you'] .inbox-item").filter({ hasText: "You're Accountable for it." }).first() },
  { name: 'other-project', project: OTHER, id: 'dro-2', needs: true, row: (p) => p.locator(`section[aria-label='Tasks that need you'] [data-inbox-task^="${OTHER}/"]`).first() },
  { name: 'only-you', project: HERE, id: 'yoke-7k2.5', needs: true, row: (p) => p.locator('[data-hands-id="step"] .pill-open') },
  { name: 'merge', project: HERE, id: 'yoke-m1', needs: true, row: (p) => p.locator("section[aria-label='Merge approvals'] .merge-ask-title button").first() },
];

const seed = ({ here, other, rows }) => {
  if (sessionStorage.seeded) return;
  sessionStorage.seeded = '1';
  const at = Date.now() - 3 * 3600_000;
  for (const project of [here, other]) {
    const events = [];
    for (const { id: card } of rows.filter((r) => r.project === project)) {
      for (let i = 0; i < 25; i++) {
        const id = `01${card.replace(/\W/g, '').toUpperCase()}${String(i).padStart(3, '0')}`;
        events.push({ type: 'sent', id, at: at + i * 60_000, text: `re: ${card} question ${i}: does the box stay where it is while the history grows?`, to: project, label: 'AD' });
        events.push({ type: 'reply', id, at: at + i * 60_000 + 5000, file: `${id}.md`, seq: null, is_final: true, text: `Answer ${i} on this task. Only the messages above it scroll.` });
      }
    }
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify(events));
  }
  localStorage.setItem('yoke-mock-hands', JSON.stringify({ items: [{ id: 'step', project: here, source: `task/${here}/yoke-7k2.5`, need: { title: 'Plug in the test headset', steps: ['Plug it in.'] }, done: false, active: true }] }));
};

async function inbox(browser, [, width, height]) {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(seed, { here: HERE, other: OTHER, rows: ROWS.map(({ project, id }) => ({ project, id })) });
  await page.goto(`${process.env.YOKE_MOCK_URL}?shared&orchard=needs&tasknews&merge=49&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async ([here, other]) => {
    const app = await import('/src/app.ts');
    // A project's tasks are read once it has been opened.
    app.select(other);
    app.select(here);
    await app.call('bead_write', { id: here, bead: 'yoke-m1', write: { kind: 'comment', text: 'Unblock:\nThe blocker: Merging the voice composer is at your approval threshold.\nProposed fix: Merge PR #49; a revert undoes it.\nWhat you can do: Approve merging PR #49.' } });
    app.setMode({ kind: 'inbox' });
    await (await import('/src/components/hands.ts')).refreshHands(true);
  }, [HERE, OTHER]);
  return { page, context, errors };
}

const read = (page) => page.evaluate(() => {
  const panel = document.querySelector('.task-panel .drawer');
  const box = (el) => { const r = el?.getBoundingClientRect(); return r && { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height }; };
  const scroll = panel.querySelector('.task-scroll');
  const needs = panel.querySelector('.task-meta > .unblock'), desc = panel.querySelector('.task-meta > [data-task-section="description"]');
  return {
    window: { width: innerWidth, height: innerHeight },
    title: box(panel.querySelector('.drawer-head')), text: box(panel.querySelector('.task-compose .vc-text')), send: box(panel.querySelector('.task-compose .vc-send')), compose: box(panel.querySelector('.task-compose')),
    needs: box(needs), needsFirst: !!needs && (!desc || !!(needs.compareDocumentPosition(desc) & Node.DOCUMENT_POSITION_FOLLOWING)),
    last: box([...scroll.querySelectorAll('.discussion-line')].at(-1)), scroll: box(scroll), top: scroll.scrollTop,
    fromEnd: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight, long: scroll.scrollHeight > scroll.clientHeight * 2,
  };
});

async function presses(browser, engine, size) {
  const { page, context, errors } = await inbox(browser, size);
  const main = page.locator('main.inbox');
  for (const r of ROWS) {
    const name = `${engine} ${size[0]} ${r.name}`;
    const row = r.row(page);
    await row.waitFor();
    const id = await row.evaluate((el) => el.dataset.inboxTask?.split('/')[1] ?? el.closest('[data-bead-id]').dataset.beadId);
    await row.click();
    const panel = page.locator(`.window > .task-panel .drawer[data-card="${id}"]`);
    await panel.locator('.task-chat .discussion-line').nth(id === r.id ? 49 : 0).waitFor({ timeout: 15_000 })
      .catch(async (e) => { await page.screenshot({ path: `${out}/failed-${name.replaceAll(' ', '-')}.png` }); throw new Error(`${name}: ${id} ${e.message}`); });
    await panel.locator('.task-compose .vc-row').waitFor();
    await page.waitForTimeout(300);
    const at = await read(page);
    await page.screenshot({ path: `${out}/${name.replaceAll(' ', '-')}.png` });
    assert.equal(id, r.id, name);
    assert.equal(await main.count(), 1, `${name}: the Inbox is still the page`);
    assert.equal(await page.locator('.inbox-card').count(), 0, `${name}: no card between`);
    for (const part of ['title', 'text', 'send', 'compose']) {
      const b = at[part];
      assert.ok(b && b.height && b.top >= 0 && b.bottom <= at.window.height + 0.5 && b.left >= 0 && b.right <= at.window.width + 0.5, `${name}: ${part} is in the window: ${JSON.stringify(b)}`);
    }
    assert.ok(at.needsFirst && at.top === 0 && at.needs.top >= at.scroll.top && at.needs.top < at.scroll.bottom, `${name}: it opens at what it needs`);
    if (r.name === 'merge') assert.equal(await panel.getByRole('button', { name: 'Approve' }).count(), 0, `${name}: a merge is approved with Review`);
    if (r.name === 'news') assert.equal(await panel.getByRole('button', { name: 'Approve' }).count(), 1, `${name}: anything else is approved here`);
    await panel.locator('.task-places [data-place="Chat"]').click();
    await page.waitForTimeout(100);
    const end = await read(page);
    assert.ok(end.long && end.fromEnd <= 2, `${name}: Chat goes to the newest message of a long history, ${end.fromEnd}px away`);
    assert.ok(end.last.bottom <= end.scroll.bottom + 0.5 && end.scroll.bottom <= end.compose.top + 1, `${name}: the newest message is above the box`);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.equal(await main.count(), 1, `${name}: Escape closes the task, not the Inbox`);
    // The pill's row is known by its title.
    assert.equal(await page.evaluate(() => (document.activeElement?.closest('[data-hands-id]')?.querySelector('[data-inbox-task]') ?? document.activeElement)?.dataset.inboxTask), `${r.project}/${r.id}`, `${name}: focus is back on its row`);
    console.log(`ok ${name}`);
  }
  assert.deepEqual(errors, [], `${engine} ${size[0]}`);
  await context.close();
}

/** A smooth scroll up the task from its newest message, with the whole window redrawn while it moves. */
async function scrolls(browser, engine) {
  const { page, context, errors } = await inbox(browser, SIZES[0]);
  await ROWS[0].row(page).click();
  await page.locator('.task-panel .task-chat .discussion-line').nth(49).waitFor();
  await page.locator('.task-panel .task-places [data-place="Chat"]').click();
  await page.waitForTimeout(300);
  const frames = await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    const scroll = document.querySelector('.task-panel .task-scroll');
    const start = scroll.scrollTop, seen = [];
    scroll.scrollBy({ top: -900, behavior: 'smooth' });
    let drew = null, still = 0;
    const began = performance.now();
    while (performance.now() - began < 5000 && still < 20) {
      await new Promise(requestAnimationFrame);
      const y = start - document.querySelector('.task-panel .task-scroll').scrollTop;
      if (drew === null && y > 30 && y < 800) { app.render(); drew = y; }
      still = seen.length && seen.at(-1) === y && y > 0 ? still + 1 : 0;
      seen.push(y);
    }
    return { drew, seen, same: scroll.isConnected };
  });
  assert.ok(frames.drew !== null && frames.same, `${engine}: redrawn while it was moving: ${JSON.stringify(frames)}`);
  assert.ok(Math.abs(frames.seen.at(-1) - 900) <= 2, `${engine}: the scroll ran its full length: ${frames.seen.at(-1)}`);
  assert.ok(frames.seen.every((y, i) => !i || y >= frames.seen[i - 1] - 1), `${engine}: it never jumped back`);
  assert.deepEqual(errors, []);
  await context.close();
  console.log(`ok ${engine} scroll through a redraw at ${Math.round(frames.drew)}px`);
}

for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  if (process.argv[3] && process.argv[3] !== engine) continue;
  const browser = await type.launch({ headless: true });
  try {
    for (const size of SIZES) await presses(browser, engine, size);
    await scrolls(browser, engine);
  } finally {
    await browser.close();
  }
}
