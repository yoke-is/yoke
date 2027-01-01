// Headless check of a project whose Concierge isn't running (the terminal it ran in was closed): the
// agents panel says so in plain words, without kitchen's error, whether its whole kitchen is down or
// only the Concierge exited, here and on another Mac; a project's own chat says it too. Kitchen's error
// shows only under Details, and nothing offers to start them unless that Mac's Kitchen can do it safely:
// then Start agents brings them back, or says why not with the cause's own fix as the main button. File a ticket opens the report form, which
// once sent is only its confirmation; Troubleshoot in Claude Code opens the words to copy.
//   python3 scripts/check-ui.py -- node dev/agentsNotRunning.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
/** The panel's picture, taken again when a poll drew a new panel in place of the one being taken. */
const shoot = async (panel, path) => {
  for (let left = 5; ; left--) {
    try { return await panel.screenshot({ path, animations: 'disabled' }); } catch (e) { if (!left || !/not attached|not visible|to be stable/.test(e.message)) throw e; }
  }
};
const VERSION = "Yoke can't work with this project's agents yet.";
const says = { off: "This project's agents aren't running.", 'mac-off': "Agents on imac aren't running.", closed: "This project's agents aren't running.", refused: "Yoke couldn't read this project's agents.", exited: 'Not running', 'mac-exited': 'Not running', newer: VERSION, older: VERSION, 'mac-newer': VERSION.replace("this project's agents", 'the agents on imac'), 'mac-older': VERSION.replace("this project's agents", 'the agents on imac') };
const UNSAFE = "Kitchen on their Mac is too old to restart them safely from here. File a ticket for help bringing them back. File a ticket Troubleshoot in Claude Code";
const tag = process.env.SHOT_TAG ?? 'after';
try {
  const errors = [];
  for (const scheme of ['light', 'dark']) {
    for (const [flag, words] of Object.entries(says)) {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: scheme })).newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?restart=${flag}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const panel = page.locator('aside.panel');
      // The other Mac's agents are read some seconds after this one's.
      const line = panel.getByText(words, { exact: true });
      await line.waitFor().catch(() => {});
      if (scheme === 'light') await page.screenshot({ path: `${out}/window-${flag}-${tag}.png`, animations: 'disabled' });
      assert.equal(await line.count(), 1, flag);
      assert.doesNotMatch(await page.locator('body').innerText(), /ERR_KITCHEN/, `${flag}: Kitchen's own error stays under Details`);
      assert.equal(await page.getByRole('button', { name: /^(Start agents|Try again)/ }).count(), 0, flag);
      assert.equal(await page.locator('.restart-chat').count(), /^(off|closed|newer|older)$/.test(flag) ? 1 : 0, `${flag}: the chat says so too`);
      if (flag === 'off' || flag === 'closed') {
        const strip = page.locator('.restart-chat');
        assert.ok((await strip.innerText()).startsWith(words), flag);
        assert.equal((await strip.innerText()).replace(/\s+/g, ' ').includes(UNSAFE), flag === 'off', flag);
        // A poll's redraw between the press and its toggle event closes it again: press once more.
        for (let left = 5; left; left--) {
          await strip.locator('summary').click();
          await page.evaluate(async () => (await import('/src/app.ts')).render());
          if (await strip.locator('details').evaluate((d) => d.open)) break;
        }
        assert.match(await strip.locator('.restart-details p').innerText(), /ERR_KITCHEN/);
        assert.equal(await strip.locator('details').evaluate((d) => d.open), true, 'a redraw keeps it open');
        assert.equal(await panel.locator('details.restart-details').evaluate((d) => d.open), false, "the panel's is its own");
        await strip.locator('summary').click();
        await page.screenshot({ path: `${out}/chat-${flag}-${scheme}-${tag}.png`, animations: 'disabled' });
      }
      assert.doesNotMatch(await panel.innerText(), /supervisor unavailable|kitchen open|No Concierge in swarm/, flag);
      // Every project's panel lists the same places: the person, This Mac, then the other Mac.
      assert.deepEqual(await panel.locator('.owner-head, .mac-head .name').evaluateAll((els) => els.map((el) => el.matches('.owner-head') ? '#' : el.textContent.trim()).slice(0, 3)), ['#', 'This Mac', 'Sunroom iMac'], `${flag}: the same rows as while its agents run`);
      // Measured in one step, so a poll can't replace the panel between the line and its box.
      assert.equal(await page.evaluate((words) => {
        const box = document.querySelector('aside.panel').getBoundingClientRect();
        const line = [...document.querySelectorAll('aside.panel *')].find((el) => !el.children.length && el.textContent.trim() === words).getBoundingClientRect();
        return line.left >= box.left && line.right <= box.right;
      }, words), true, `${flag}: the words fit the panel`);
      await shoot(panel, `${out}/not-running-${flag}-${scheme}.png`);
      await page.close();
    }
  }
  // Start agents, where it can: a refusal in plain words with its fix, or the agents back.
  await Promise.all(['light', 'dark'].flatMap((scheme) => [['off', 'disk_full', 'Free up space'], ['off', 'not_signed_in', 'Sign in to Claude'], ['off', 'survivor_unknown', null], ['mac-off', 'runtime_missing', null], ['off', 'held', null], ['mac-off', 'held', null], ['off', 'up', null]].map(async ([restart, start, fix]) => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: scheme })).newPage();
    page.setDefaultTimeout(20_000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?restart=${restart}&start=${start}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const panel = page.locator('aside.panel');
    const go = panel.getByRole('button', { name: /^Start agents/ });
    await go.waitFor();
    await page.screenshot({ path: `${out}/start-${restart}-${scheme}.png`, animations: 'disabled' });
    await go.press('Enter');
    if (start === 'up' || start === 'held') {
      await panel.locator('.restart-off:not(.restart-held)').waitFor({ state: 'detached' });
      if (start === 'held') {
        // Another Mac's agents have no chat open here, so only the panel offers it.
        const hand = page.getByRole('button', { name: /^Hand it out/ });
        await panel.locator('.restart-held').waitFor();
        assert.equal(await hand.count(), restart === 'off' ? 2 : 1, restart);
        await page.screenshot({ path: `${out}/start-held-${restart}-${scheme}.png`, animations: 'disabled' });
        await hand.first().click();
      }
      await page.locator('.restart-held').first().waitFor({ state: 'detached' });
      assert.equal(await page.locator('.restart-chat').count(), 0, start);
    } else {
      await panel.locator('.restart-problem').waitFor();
      const main = await panel.locator('.restart-acts .primary').allInnerTexts();
      assert.deepEqual(main, [fix ?? 'Try again'], start);
      assert.doesNotMatch(await page.locator('body').innerText(), /ERR_KITCHEN|Kitchen's own words/, start);
      // The narrow panel holds every button whole.
      assert.deepEqual(await panel.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return [...el.querySelectorAll('.restart-acts button, .restart-problem')].filter((b) => { const r = b.getBoundingClientRect(); return r.left < box.left || r.right > box.right || b.scrollWidth > b.clientWidth + 1; }).map((b) => b.textContent);
      }), [], `${start}: fits`);
      await page.screenshot({ path: `${out}/start-${start}-${scheme}.png`, animations: 'disabled' });
      if (start === 'disk_full') {
        await panel.getByRole('button', { name: /^Free up space/ }).click();
        await page.waitForFunction(() => window.__opened?.includes('System Settings > Storage'));
      }
    }
    await page.close();
  })));
  for (const scheme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: scheme, permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?restart=off`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const acts = page.locator('aside.panel .restart-acts');
    const [ticket, fix] = [acts.getByRole('button', { name: 'File a ticket' }), acts.getByRole('button', { name: 'Troubleshoot in Claude Code' })];
    // Measured in one step, once both are there: a poll's redraw replaces the buttons between two.
    const { color, a, b } = await (await page.waitForFunction(() => {
      const [ticket, fix] = ['File a ticket', 'Troubleshoot in Claude Code'].map((name) => [...document.querySelectorAll('aside.panel .restart-acts button')].find((el) => el.textContent === name && el.checkVisibility()));
      return ticket && fix && { color: getComputedStyle(ticket).backgroundColor, a: ticket.getBoundingClientRect().toJSON(), b: fix.getBoundingClientRect().toJSON() };
    }, null, { timeout: 10_000 })).jsonValue();
    assert.equal(color, 'rgb(255, 178, 0)', 'File a ticket is amber');
    assert.ok(Math.abs(a.y - b.y) < 2 && b.x >= a.x + a.width, `Troubleshoot is to its right: ${JSON.stringify([a, b])}`);
    await fix.click();
    const trouble = page.getByRole('dialog', { name: 'Troubleshoot' });
    await trouble.getByText('Diagnostics from Yoke').waitFor();
    await page.screenshot({ path: `${out}/troubleshoot-${scheme}.png`, animations: 'disabled' });
    await trouble.getByRole('button', { name: 'Copy' }).click();
    await trouble.getByRole('button', { name: 'Copied' }).waitFor();
    await page.screenshot({ path: `${out}/copied-${scheme}.png`, animations: 'disabled' });
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await trouble.locator('pre').textContent());
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    assert.equal(await trouble.count(), 1, 'a redraw keeps it open');
    await page.keyboard.press('Escape');
    await trouble.waitFor({ state: 'detached' });
    await ticket.click();
    const report = page.getByRole('dialog', { name: 'Report a problem' });
    await report.getByLabel('Your email').fill('pat@example.com');
    await report.getByLabel('Subject').fill('Agents stopped');
    await report.getByLabel('What happened?').fill("They don't start.");
    await page.screenshot({ path: `${out}/ticket-${scheme}.png`, animations: 'disabled' });
    await report.getByRole('button', { name: 'Send report' }).click();
    await report.getByText('Sent.').waitFor();
    assert.equal((await report.innerText()).trim(), "Sent. We'll reply by email and on your ticket's page.");
    await page.screenshot({ path: `${out}/sent-${scheme}.png`, animations: 'disabled' });
    await report.getByRole('button', { name: 'Close' }).click();
    await report.waitFor({ state: 'detached' });
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log('agents not running check passed');
} finally {
  await browser.close();
}
