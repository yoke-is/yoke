// Headless check: a guest cut off from the room (?mode=guest&cutoff) is told why, also in a
// greyed message box, and can leave the project. One cut off while typing sees why the send was
// refused and keeps their words, until the window refreshes and the greyed box takes its place.
//   python3 scripts/check-ui.py -- node dev/cutoffGuestSend.check.mjs OUT_DIR [chromium|webkit]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const REASON = "This project no longer lets your Yoke account in. Ask DROdio for a new link, or leave it.";
// What the core answers a send once the guest is out: `ended` (left_org) in src-tauri/src/guest.rs.
const REFUSAL = 'This project no longer lets your Yoke account in.';
const GREYED = 'Message: This project no longer lets your Yoke account in';
const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const engine = kind === 'webkit' ? webkit : chromium;
const browser = await engine.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['mode', 'guest'], ['cutoff', '1'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor();
  const notice = page.locator('main.chat .banner').filter({ has: page.getByText(REASON, { exact: true }) });
  await notice.getByRole('button', { name: 'Leave project', exact: true }).waitFor({ timeout: 5000 });
  const greyed = page.locator('main.chat .composer-wrap').getByRole('textbox', { name: GREYED, exact: true });
  await greyed.waitFor({ timeout: 5000 });
  assert.equal(await greyed.isDisabled(), true);
  // The browsers' own grey for a placeholder is too faint to read here.
  const [words, faint] = await greyed.evaluate((e) => [getComputedStyle(e, '::placeholder').color, getComputedStyle(e).color]);
  assert.equal(words, faint, 'the reason is in the theme\'s own grey');
  assert.equal(await page.locator('main.chat .composer-wrap button').count(), 0);
  assert.equal(await page.getByRole('textbox', { name: 'Message', exact: true }).count(), 0);
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-${kind}-cutoff-cannot-send.png` });
  console.log(`${kind}: told why, with a greyed message box and a way to leave`);

  url.searchParams.delete('cutoff');
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor();
  // The core has marked the guest out; the window hasn't re-read their state yet.
  await page.evaluate((message) => {
    const ipc = window.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = async (cmd, ...rest) => {
      if (cmd === 'chat_send') throw { kind: 'failed', message };
      const answer = await invoke(cmd, ...rest);
      return cmd === 'guest_view' ? { ...answer, connected: false, removed: true, left_org: true } : answer;
    };
  }, REFUSAL);
  const box = page.getByRole('textbox', { name: 'Message', exact: true });
  await box.fill('Half a thought');
  await box.press('Enter');
  await page.locator('main.chat .composer-wrap').getByText(REFUSAL, { exact: true }).waitFor({ timeout: 5000 });
  assert.equal((await box.innerText()).trim(), 'Half a thought');
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? 'after'}-${kind}-cutoff-while-typing.png` });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await greyed.waitFor({ timeout: 5000 });
  assert.equal(await box.count(), 0);
  console.log(`${kind}: cut off while typing, told why with the words kept, then the greyed box`);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
