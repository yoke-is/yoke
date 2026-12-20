// Headless check: a guest sees once, whatever page is open, that a task they're Accountable for or
// Informed on is blocked or done; the host's task page names only those who aren't told.
//   python3 scripts/check-ui.py -- node dev/guestTold.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
// Longer than the window, so the top of the chat is out of sight.
const chat = Array.from({ length: 40 }, (_, i) => [
  { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: '01SEEDLOCAL', label: 'Concierge', text: `Question ${i}` },
  { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}.\n\nIts second paragraph.` },
]).flat();
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const errors = [];
async function open(query, view, width = 1280) {
  const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((events) => localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify(events)), chat);
  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&update=none&${query}`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), view);
  return page;
}
try {
  const one = 'Done: task-m1 Sign the Mac build · Shared project';
  const two = '2 tasks changed · Shared project:\nBlocked: task-m2 Hold Space to talk\nDone: task-m1 Sign the Mac build';
  for (const [view, changes, said, width] of [['chat', 1, one, 1280], ['library', 1, one, 1280], ['board', 2, two, 820]]) {
    const page = await open('mode=guest', view, width);
    if (view === 'chat') await page.locator('.thread [data-msg^="q39"]').first().waitFor();
    /** Where `said` can be read on screen now. */
    const inSight = () => page.evaluate((text) => [...document.querySelectorAll('.toast, .notice')].filter((e) => {
      const r = e.getBoundingClientRect();
      const top = document.elementsFromPoint(r.x + r.width / 2, r.y + r.height / 2).find((x) => getComputedStyle(x).pointerEvents !== 'none');
      return e.textContent === text && r.top >= 0 && r.bottom <= innerHeight && (e.matches('.toast') || top === e);
    }).map((e) => e.className), said);
    // Their Yoke has looked once, before anything changed.
    await page.evaluate(() => window.__hostFrame(0));
    await page.waitForFunction(() => Object.keys(localStorage).some((k) => k.startsWith('yoke.told.')));
    await page.evaluate((n) => window.__hostFrame(n), changes);
    await page.locator(view === 'board' ? '.notice' : '.toast').waitFor({ timeout: 10_000 });
    assert.deepEqual(await inSight(), [view === 'board' ? 'notice notice-lines' : 'toast toast-lines'], `${view}: said once, in sight`);
    await page.screenshot({ path: `${out}/guest-told-${view}.png` });
    // The host's app sends the same changes with every list: they aren't told again.
    await page.evaluate(async () => (await import('/src/app.ts')).showNotice('Something else'));
    await page.locator('.toast').waitFor({ state: 'detached' });
    await page.evaluate((n) => window.__hostFrame(n), changes);
    await page.waitForTimeout(3_000);
    assert.deepEqual(await inSight(), [], `${view}: told again`);
    await page.close();
  }

  // The host's page: the guest on the Informed list is told in their Yoke, the agent by Yoke in chat.
  const page = await open('members=2', 'board');
  await page.locator('.board-view .card:not(.epic-card)').first().click();
  const informed = page.locator('.drawer .arci-informed');
  const box = informed.getByRole('combobox', { name: 'Informed', exact: true });
  await box.waitFor({ timeout: 15_000 });
  const note = informed.locator('.arci-note');
  for (const [name, says] of [['Sam Ortiz', []], ['ops', ["Yoke tells ops in chat when it's blocked or done."]]]) {
    // Once someone is listed, + opens the box for the next.
    if (!(await box.count())) await informed.locator('.task-people-add').click();
    await box.click();
    await informed.getByRole('option', { name, exact: true }).click();
    await informed.locator('.arci-chip', { hasText: name }).waitFor();
    const now = await note.allTextContents();
    assert.deepEqual(now.map((t) => t.replace("You're told here when it's blocked or done. ", '')).filter((t) => !t.startsWith("You're told")), says);
  }
  await informed.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/host-informed.png` });
  assert.deepEqual(errors, []);
  console.log('guest told: OK');
} finally {
  await browser.close();
}
