// Headless check: Discuss on an Inbox card talks with the project lead inside the card. The
// exchange stays out of the main chat until "Take it to the main chat" posts it there.
//   python3 scripts/check-ui.py -- node dev/inboxCardChat.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?asks&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));

  const ask = page.locator("section[aria-label='Needs your answer'] .inbox-item").first();
  await ask.waitFor();
  // Kept to open the same card again once the chat has marked the question seen.
  const item = await page.evaluate(async () => (await import('/src/components/inboxView.ts')).currentInbox().answer[0]);
  await ask.click();
  const card = page.locator('.inbox-card');
  await card.getByRole('button', { name: 'Discuss' }).click();
  const box = card.locator('.card-chat textarea');
  await box.waitFor();
  await card.screenshot({ path: `${out}/card-chat-open${tag}.png` });

  const words = 'What happens to links already sent if we pick 24 h?';
  await box.fill(words);
  await box.press('Enter');
  await card.locator('.card-chat-line.reply').first().waitFor({ timeout: 30_000 });
  const said = await page.evaluate(async (w) => {
    const { chat } = await import('/src/chat.ts');
    const app = await import('/src/app.ts');
    const events = chat.threads.get(app.state.projects[0].id) ?? [];
    return events.filter((e) => e.type === 'sent' && e.text === w).map((e) => ({ to: e.to, cook: e.cook ?? null, context: (e.context ?? '').split('\n')[0] }));
  }, words);
  // It reached the lead (no cook named), marked as said in the card.
  assert.equal(said.length, 1, JSON.stringify(said));
  assert.equal(said[0].cook, null);
  assert.match(said[0].context, /Inbox card discussion/);
  await card.screenshot({ path: `${out}/card-chat-answered${tag}.png` });

  // The main chat doesn't show it.
  await page.keyboard.press('Escape');
  await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    app.setMode({ kind: 'view' });
    app.select(app.state.projects[0].id);
    app.setView('chat');
  });
  await page.locator('.chat .col, .col').first().waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.getByText(words, { exact: true }).count(), 0, 'the card message shows in the main chat');
  await page.screenshot({ path: `${out}/card-chat-main-before-move${tag}.png` });

  // Take it to the main chat: it shows there, quoted, marked as from the card.
  await page.evaluate(async (i) => {
    (await import('/src/app.ts')).setMode({ kind: 'inbox' });
    (await import('/src/components/inboxCard.ts')).openInboxCard({ kind: 'ask', item: i, discuss: () => {} });
  }, item);
  await card.getByRole('button', { name: 'Discuss' }).click();
  await card.locator('.card-chat-line').first().waitFor();
  await card.getByRole('button', { name: 'Take it to the main chat' }).click();
  await card.waitFor({ state: 'detached' });
  const moved = page.locator('[data-msg]', { hasText: 'Taking our discussion of' }).first();
  await moved.waitFor();
  assert.match(await moved.innerText(), /What happens to links already sent/);
  await page.getByText('From an Inbox card').first().waitFor();
  await page.screenshot({ path: `${out}/card-chat-main-after-move${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
