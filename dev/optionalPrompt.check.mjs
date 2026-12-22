// Headless check that an agent tool's optional tip is a quiet note with its own Not now, never a
// waiting-on-you card or a blocked agent, and that a real prompt stays up through later reads
// and stays in place without its buttons when it closes on its own.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/optionalPrompt.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
// The status lights read every agent's screen this often (statusLights.ts LIGHT_MS).
const READ_MS = 15_000;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const waiting = page.locator('.agent-prompt h3', { hasText: 'waiting on you' });

  // The "Teach auto mode" tip, as the Concierge's screen showed it. `calm` leaves no other agent
  // blocked, so the light shows whether the tip counts as one.
  await page.goto(`${process.env.YOKE_MOCK_URL}?prompt=offer&calm`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.agent-prompt').first().waitFor();
  await page.locator('.agent-prompt').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/optional-tip-${tag}.png` });
  if (tag === 'after') {
    assert.equal(await waiting.count(), 0, 'a tip is not a waiting-on-you card');
    assert.equal(
      await page.locator('.agent-offer .offer').textContent(),
      "AD's terminal shows an optional tip: \u201cTeach auto mode about your environment?\u201d Press Not now to dismiss it.",
    );
    // Kitchen reads the agent at the tip as blocked; a tip alone doesn't make it count as blocked.
    const light = await page.locator('nav.side .project-switch .mono').getAttribute('aria-label');
    assert.ok(light?.startsWith('Status '), `the project's light is read: ${light}`);
    assert.ok(!/agents? (is|are) blocked/.test(light), `the light doesn't count the agent at a tip as blocked: ${light}`);
    assert.ok(light.endsWith('; 1 agent is at an optional tip'), `the light says where the agent is held: ${light}`);
    // The Agents panel reads the tip the same way: each row at it (this Mac's and the other Mac's
    // Concierge) is amber with the light's words, not 'blocked', and no count says it needs you:
    // the 'needs you' counted over the people add up to the red rows alone.
    const panel = page.locator('aside.panel');
    const tipRows = panel.locator('li.agent', { has: page.locator('[title$="at an optional tip"]') });
    await tipRows.first().waitFor();
    for (const cls of await tipRows.evaluateAll((els) => els.map((e) => e.className))) {
      assert.ok(/(^|\s)mark-amber(\s|$)/.test(cls) && !/(^|\s)(mark-red|blocked)(\s|$)/.test(cls), `the row at the tip is amber, not blocked: ${cls}`);
    }
    assert.deepEqual([...new Set(await tipRows.locator('.now').allTextContents())], ['At an optional tip'], 'the row says where it is held');
    const counted = await panel.locator('li.owner-head .agent-counts').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? ''));
    const needYou = counted.reduce((n, c) => n + Number(/(\d+) needs? you/.exec(c)?.[1] ?? 0), 0);
    const redRows = await panel.locator('li.agent.mark-red:not(.mac-head)').count();
    assert.equal(needYou, redRows, `only red rows, and so no row at the tip, count as needing you: ${JSON.stringify(counted)}`);
    await panel.screenshot({ path: `${out}/optional-tip-panel-${tag}.png` });
    await page.locator('.agent-offer button.offer-dismiss', { hasText: 'Not now' }).click();
    await page.locator('.agent-offer').waitFor({ state: 'detached' });
  }

  // A real permission prompt: it stays through later reads, then closes in the terminal.
  await page.goto(`${process.env.YOKE_MOCK_URL}?prompt=1`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await waiting.first().waitFor();
  assert.equal(await waiting.textContent(), 'AD is waiting on you');
  await page.waitForTimeout(2 * READ_MS + 1000);
  assert.equal(await waiting.count(), 1, 'still up after two more reads');
  await waiting.first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/real-prompt-persists-${tag}.png` });
  await page.evaluate(() => window.__promptLeaves());
  // Two reads in a row must miss it: one may have caught a redraw.
  await waiting.first().waitFor({ state: 'detached', timeout: 2 * READ_MS + 10_000 });
  if (tag === 'after') {
    const closed = page.locator('.agent-prompt', { hasText: 'Do you want to proceed?' });
    assert.equal(await closed.locator('[role="status"]').textContent({ timeout: 5000 }), 'AD is no longer asking this.');
    assert.equal(await closed.locator('button').count(), 0, 'a closed question has no buttons');
    assert.equal(await page.getByText('closed without an answer').count(), 0, 'no line guesses how it closed');
    // Drawn again, it stays closed.
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    assert.equal(await closed.count(), 1);
    assert.equal(await closed.locator('button').count(), 0, 'drawing the chat again brings no button back');
    await closed.scrollIntoViewIfNeeded();
  }
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/real-prompt-closed-${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
