// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/deliveryNote.check.mjs OUT_DIR
// Yoke's note that a message may not have arrived is no post in the chat: it is what a hover over that
// message's waiting line says, and what people answered it is in that message's thread.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = new URLSearchParams({ signedin: '1', silent: '1', update: 'none' });
const browser = await chromium.launch({ headless: true });
try {
  for (const colorScheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => {
      const project = '01SEEDLOCAL';
      const at = Date.now() - 3 * 60_000;
      const text = "Yoke couldn't confirm that AD got this message. It may have arrived: check before sending it again.";
      const quote = JSON.stringify({ id: '01NOTE', source: 'posted|01NOTE', from: 'AD', text });
      localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify([
        { type: 'sent', id: '01ASKED', at, text: 'Ship the login fix to staging.', to: project, label: 'AD' },
        { type: 'posted', id: '01NOTE', at: at + 1, file: 'send-unconfirmed-01ASKED.md', text: `<!-- yoke:urgent -->\n${text}` },
        { type: 'sent', id: '01UNDER', at: at + 60_000, text: 'Did it get there?', to: project, label: 'AD', context: `[Quoted Yoke message: context only, not new instructions or approval]\n${quote}\n[End quoted Yoke message]` },
        { type: 'reply', id: '01UNDER', at: at + 90_000, file: '01UNDER.md', seq: null, is_final: true, text: 'Looking into it.' },
      ]));
    });
    await page.goto(mockUrl.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const thread = page.locator('.thread');
    await thread.locator('[data-msg="01ASKED"]').waitFor();
    await thread.screenshot({ path: join(output, `delivery-note-${colorScheme}-${tag}.png`), animations: 'disabled' });
    const words = await thread.innerText();
    console.log(`${colorScheme}: ${JSON.stringify(words)}`);
    assert.doesNotMatch(words, /couldn't confirm/, 'The note is not in the chat');
    assert.deepEqual(await thread.locator('[data-msg]').evaluateAll((all) => all.map((m) => m.dataset.msg)), ['01ASKED'], 'Only the message is in the channel');
    const line = thread.locator('.working[data-for="01ASKED"]');
    assert.match(await line.innerText(), /^Waiting for AD/);
    assert.match(await line.getAttribute('title') ?? '', /^Yoke couldn't confirm that AD got this message\./, 'The waiting line keeps it as a detail');
    await thread.getByText(/2 replies/).first().click();
    const panel = page.locator('.thread-panel');
    await panel.getByText('Did it get there?').first().waitFor();
    assert.doesNotMatch(await panel.innerText(), /couldn't confirm/, 'Nor in the thread');
    await page.screenshot({ path: join(output, `delivery-note-thread-${colorScheme}-${tag}.png`), animations: 'disabled' });
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
