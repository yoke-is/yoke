// Headless check that a task's words picked across a pill citing the host's iMessage can't go in a
// message, while the words beside it, or the same pick when the cited message is an ordinary one, can.
//   python3 scripts/check-ui.py -- node dev/hostOnlyPill.check.mjs OUT_DIR [webkit]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import * as playwright from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const browser = await playwright[process.argv[3] ?? 'chromium'].launch();
try {
  for (const mine of [true, false]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await context.addInitScript((imessage) => {
      localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify([
        { type: 'sent', id: '01M9MAJBPEPKKS6V7RJBGMYF47', at: Date.now() - 600_000, to: '01SEEDLOCAL', label: 'Concierge', author: { name: 'You', role: 'host' },
          text: `${imessage ? '<!-- yoke:imessage {"chat":"cht_1","message":"msg_1"} Private. -->\n' : ''}Let me talk to it.` },
      ]));
    }, mine);
    const page = await context.newPage();
    await page.goto(`${process.env.YOKE_MOCK_URL}?calm`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      app.setView('board');
      (await import('/src/board.ts')).openBead('yoke-7k2');
      app.render();
    });
    const pill = page.locator('.drawer .desc .msg-pill');
    // The panel is drawn again once its comments are read.
    await page.locator('.drawer .card-comment').first().waitFor();
    // It opens at its newest message, with the pill scrolled under the title. Details goes up to the pill and
    // stays: a scroll from here can come before the panel's own first one is reported, and be undone.
    await page.locator('.drawer .task-places').getByRole('button', { name: 'Details' }).click();
    const ends = await (await page.waitForFunction(() => {
      const desc = document.querySelector('.drawer .desc');
      const cited = desc?.querySelector('.msg-pill');
      if (!cited) return null;
      const chip = cited.getBoundingClientRect();
      if (!cited.contains(document.elementFromPoint(chip.left + chip.width / 2, chip.top + chip.height / 2))) return null;
      const walk = document.createTreeWalker(desc, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const at = walk.currentNode.data.indexOf('Talk to the composer');
        if (at < 0) continue;
        const r = document.createRange();
        r.setStart(walk.currentNode, at + 2);
        r.setEnd(walk.currentNode, at + 20);
        const b = r.getClientRects()[0];
        return b && { y: b.top + b.height / 2, left: b.left, right: b.right, before: chip.left - 1 };
      }
      return null;
    })).jsonValue();
    const pick = async (to) => {
      await page.mouse.move(ends.right, ends.y);
      await page.mouse.down();
      await page.mouse.move(to, ends.y, { steps: 8 });
      await page.mouse.up();
      const ask = page.locator('.yk-copy-ask');
      await ask.waitFor({ timeout: 5000 });
      const got = { over: await pill.evaluate((el) => getSelection().containsNode(el, true)), refused: await ask.isDisabled() };
      await page.screenshot({ path: `${out}/${mine ? 'imessage' : 'ordinary'}-${got.over ? 'across' : 'beside'}.png` });
      // A press elsewhere clears the pick, as a person would.
      await page.locator('.drawer .title-edit, .drawer h2').first().click();
      await ask.waitFor({ state: 'detached', timeout: 5000 });
      return got;
    };
    assert.deepEqual(await pick(ends.left), { over: false, refused: false });
    assert.deepEqual(await pick(ends.before), { over: true, refused: mine });
    await context.close();
  }
  console.log('host-only pill check passed');
} finally {
  await browser.close();
}
