// Headless check: filing a ticket from Help's card leaves only "Filed." in its thread, and the ticket's
// link under it, which is still there after a reload.
//   python3 scripts/check-ui.py -- node dev/helpTicket.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { inApp } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // The page's own thread, put back after the reload: the mock keeps none.
  const show = async (thread) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
    const id = await page.evaluate(async () => (await import('/src/app.ts')).selectedProject().id);
    const events = thread.map((e) => (e.type === 'sent' ? { ...e, to: id } : e));
    await inApp(page, '/src/chat.ts', ({ chat }, [id, events]) => { chat.threads.set(id, events); }, [id, events]);
    await inApp(page, '/src/threadOpen.ts', ({ setThread }, id) => { setThread(id, 'help-check'); }, id);
    await inApp(page, '/src/app.ts', (app) => { app.setMode({ kind: 'view' }); void app.setView('chat'); app.render(); });
  };
  const asked = [
    { type: 'sent', id: 'help-check', at: Date.now() - 2000, text: '@help my project says offline', to: 'x', label: 'Concierge', author: { name: '', role: 'host' } },
    { type: 'reply', id: 'help-check', at: Date.now() - 1000, file: 'help-check.md', seq: null, is_final: true, text: 'Worth a ticket.\n\n<!-- yoke:ticket\nsubject: Project shows offline\nsummary: It shows offline while its kitchen runs.\n-->' },
  ];
  await show(asked);
  await page.locator('.help-card input[name=email]').fill('pat@example.com');
  await page.locator('.help-card').getByRole('button', { name: 'File' }).click();
  const line = page.locator('.help-ticket');
  await line.waitFor();
  assert.equal(await page.locator('.help-card').count(), 0);
  await page.screenshot({ path: `${out}/help-ticket-1-filed.png` });
  const thread = await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    return (await import('/src/chat.ts')).chat.threads.get(app.selectedProject().id).filter((e) => e.id === 'help-check');
  });
  assert.equal(thread.length, 3);
  assert.ok(!JSON.stringify(thread).includes('support/t/'), 'no link in the chat');
  await show(thread);
  await line.waitFor();
  assert.match(await line.locator('a').getAttribute('data-href'), /^https:\/\/yoke\.is\/support\/t\/#/);
  await line.screenshot({ path: `${out}/help-ticket-2-after-reload.png` });
  assert.deepEqual(errors, []);
  console.log('Help ticket: the chat holds no link, and the link is still there after a reload.');
} finally {
  await browser.close();
}
