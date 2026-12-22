// python3 scripts/check-ui.py --base origin/main -- node dev/alreadyJoinedLink.check.mjs
// Opening the invite link of a project this Mac already joined opens it and says so; one for another
// project, while still in the joined one, is put in the Join form, with nothing to leave first.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.JOIN_SHOTS ?? mkdtempSync(join(tmpdir(), 'already-joined-'));
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?joined=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  // The mock's joined room is 32 a's; the link is the one its host would send again.
  const name = await page.evaluate(async () => {
    const room = 'a'.repeat(32);
    const internals = window.__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = (cmd, args, opts) => cmd === 'take_join_link'
      ? Promise.resolve(`yoke://join/studio/owner/${room}#k=key&i=secret`)
      : invoke(cmd, args, opts);
    const { takeJoinLink } = await import('/src/guest.ts');
    await takeJoinLink();
    const { state } = await import('/src/app.ts');
    return state.projects.find((p) => p.id === room)?.name;
  });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(out, `already-joined-${tag}.png`) });
  if (tag !== 'before') {
    assert.ok(name, 'the joined project is listed');
    await page.locator('.toast').filter({ hasText: `You're already in ${name}. Yoke opened it.` }).waitFor({ timeout: 3000 });
  }
  // An invite to another project while this Mac is still in the joined one.
  const other = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  await other.goto(`${process.env.YOKE_MOCK_URL}?joined=1&signedin=1&silent=1&update=none`);
  await other.locator('html[data-mock-ready]').waitFor();
  await other.evaluate(async () => {
    const internals = window.__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = (cmd, args, opts) => cmd === 'take_join_link'
      ? Promise.resolve(`yoke://join/harbor-two/owner/${'b'.repeat(32)}#k=key&i=secret`)
      : invoke(cmd, args, opts);
    const { takeJoinLink } = await import('/src/guest.ts');
    await takeJoinLink();
  });
  await other.waitForTimeout(300);
  await other.screenshot({ path: join(out, `other-invite-${tag}.png`) });
  if (tag !== 'before') {
    const link = other.locator('main textarea[name=link]');
    await link.waitFor({ timeout: 3000 });
    assert.match(await link.inputValue(), /harbor-two/);
    assert.equal(await other.getByRole('button', { name: /^Leave .*…$/ }).count(), 0);
  }
  console.log(`shots in ${out}`);
} finally {
  await browser.close();
}
