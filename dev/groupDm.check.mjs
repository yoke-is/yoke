// python3 scripts/check-ui.py -- node dev/groupDm.check.mjs OUT_DIR
// An invited person starts a direct message with two others from New chat. It says who it didn't
// reach and who sees it apart. A Viewer, who can't start one, isn't offered New chat.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const access of ['member', 'viewer']) {
    const mockUrl = new URL(process.env.YOKE_MOCK_URL);
    mockUrl.search = `signedin=1&silent=1&update=none&relay=up&calm&demochannels&dms&mode=guest${access === 'viewer' ? '&access=viewer' : ''}`;
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(mockUrl.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const nav = page.locator('nav.channels');
    await nav.getByText('Direct messages').waitFor().catch(async (e) => {
      await page.screenshot({ path: join(output, `group-dm-${access}-failed.png`) });
      throw e;
    });
    if (access === 'viewer') {
      assert.equal(await nav.getByRole('button', { name: 'New chat' }).count(), 0, "a Viewer can't start one");
      assert.deepEqual(errors, []);
      await page.close();
      continue;
    }
    await nav.getByRole('button', { name: 'New chat' }).click();
    const chat = page.getByRole('region', { name: 'New chat' });
    const to = chat.getByRole('combobox', { name: 'To' });
    const people = async () => (await chat.getByRole('option').evaluateAll((all) => all.map((o) => o.lastChild.textContent))).filter((n) => !n.startsWith('#'));
    await to.press('ArrowDown');
    await chat.getByRole('option', { name: 'Marlow' }).waitFor();
    const two = ['Marlow', (await people()).find((n) => n !== 'Marlow')];
    assert.ok(two[1], 'a second person to write to');
    for (const who of two) {
      await to.fill(who);
      await to.press('Enter');
    }
    const message = chat.getByRole('textbox', { name: 'Message' });
    await message.fill('Lunch at noon? OFFLINE');
    await chat.getByText('Starts one conversation with all of them. Only you and they can see it, and no agent does.').waitFor();
    await page.screenshot({ path: join(output, `group-dm-new.png`) });
    await chat.getByRole('button', { name: 'Send', exact: true }).click();
    const panel = page.locator('.dm-panel');
    await panel.getByRole('heading', { name: two.join(' and ') }).waitFor();
    await panel.getByText(`Not delivered to ${two[1]} yet`).waitFor();
    await panel.getByRole('button', { name: 'Send again' }).waitFor();
    await nav.getByRole('button', { name: `3 people ${two.join(' and ')}` }).waitFor();
    await panel.getByRole('textbox').fill('Or one? OLDYOKE');
    await panel.getByRole('button', { name: 'Send', exact: true }).click();
    await panel.getByText(`${two[1]} needs to update Yoke: it shows there as a message from you alone.`).waitFor();
    assert.equal(await page.locator('.msg', { hasText: 'Lunch at noon?' }).count(), 0, "it isn't in the chat agents read");
    await page.screenshot({ path: join(output, 'group-dm-sent.png') });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("ok: an invited person starts one with two others, sees who it missed, and a Viewer isn't offered it");
} finally {
  await browser.close();
}
