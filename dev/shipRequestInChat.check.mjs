// Headless check: in the Ship tab, "View request in Chat" opens the channel that holds the request,
// scrolls to it and highlights it, after the person moved to another channel and a long talk
// followed. In Chromium and WebKit.
//   python3 scripts/check-ui.py --base origin/main -- node dev/shipRequestInChat.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2];
if (!out) throw Error('usage: node dev/shipRequestInChat.check.mjs OUT_DIR');
const tag = process.env.SHOT_TAG ?? 'after';
const failed = [];

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&calm&shipping=unknown`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 90_000 });
  const view = (name) => page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), name);
  await view('deploy');
  // With nothing shipped yet, the ask is under "This project already ships another way".
  await page.locator('.deploy-already > summary').click();
  await page.getByRole('button', { name: 'Ask Concierge to document deployment' }).click();
  const request = page.locator('.thread .msg', { hasText: 'Investigate how this project ships.' }).last();
  await request.waitFor();
  // A talk after it pushes it off the screen, and the person goes on in another channel.
  await page.evaluate(async () => {
    const { sendMessage } = await import('/src/chat.ts');
    const { state } = await import('/src/app.ts');
    const p = state.projects.find((x) => x.id === state.selected);
    for (let i = 1; i <= 14; i++) await sendMessage(p, `Follow-up ${i}: a note about the garden.\n\nIt has a second line.\n\nAnd a third.`, undefined, false);
  });
  await page.getByText('Follow-up 14:').first().waitFor();
  await page.getByRole('button', { name: 'New channel' }).click();
  await page.getByRole('textbox', { name: 'Channel name' }).fill('garden');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await request.waitFor({ state: 'detached' });

  await view('deploy');
  await page.screenshot({ path: `${out}/${tag}-${engine.name()}-ship.png` });
  await page.getByRole('button', { name: 'View request in Chat' }).click();
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${out}/${tag}-${engine.name()}-chat.png` });
  const seen = await request.evaluateAll(([el]) => {
    if (!el) return { drawn: false };
    const box = el.getBoundingClientRect(), list = el.closest('.thread').getBoundingClientRect();
    return { drawn: true, inView: box.top >= list.top - 1 && box.top < list.bottom - 40, highlighted: el.classList.contains('shown') };
  });
  const want = { drawn: true, inView: true, highlighted: true };
  try { assert.deepEqual(seen, want); } catch { failed.push(`${engine.name()}: ${JSON.stringify(seen)}`); }
  await browser.close();
}
assert.deepEqual(failed, [], 'the request is on screen and highlighted');
console.log('ok: View request in Chat shows the request, highlighted');
