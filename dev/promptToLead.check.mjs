// Headless check that an agent's prompt the lead has never shows, and one the lead escalates shows as a
// plain card with the agent's own screen folded away.
//   python3 scripts/check-ui.py -- node dev/promptToLead.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const open = async (prompt) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    await page.goto(`${process.env.YOKE_MOCK_URL}?prompt=${prompt}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    return page;
  };
  const page = await open('escalated');
  const card = page.locator('.agent-prompt').first();
  await card.waitFor();
  await card.scrollIntoViewIfNeeded();
  const text = await card.innerText();
  console.log('card:', JSON.stringify(text));
  await card.screenshot({ path: `${out}/prompt-escalated-${tag}.png` });
  for (const said of ['Buy the domain garden.example', 'Why it needs you:', 'recommends:']) assert.ok(text.includes(said), said);
  assert.ok(!text.includes('Push the branch for review'), "the agent's screen is folded away");
  await card.locator('summary').click();
  assert.ok((await card.innerText()).includes('Push the branch for review'), 'and opens');

  // The same agent's prompt, once it has been read, while the lead has it.
  const lead = await open('lead');
  await lead.evaluate(async () => { window.__p = await import('/src/agentPrompts.ts'); });
  await lead.waitForFunction(() => [...window.__p.prompts.open.values()].flat().length > 0);
  await lead.screenshot({ path: `${out}/prompt-lead-${tag}.png` });
  assert.equal(await lead.locator('.agent-prompt').count(), 0, 'a prompt the lead has shows nowhere');
  // Its row says who has it, in amber: it isn't blocked on the person.
  const row = lead.locator('aside.panel li.agent', { has: lead.locator('[title$="waiting on the lead\'s answer"]') }).first();
  await row.waitFor();
  assert.match(await row.getAttribute('class'), /(^|\s)problem mark-amber(\s|$)/);
  assert.equal(await row.locator('.now').first().textContent(), "Waits on the lead's answer to its permission prompt");
  assert.ok(!(await lead.locator('body').innerText()).includes('Do you want to proceed?'));
  console.log('ok');
} finally {
  await browser.close();
}
