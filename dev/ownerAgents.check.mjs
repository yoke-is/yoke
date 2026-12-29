// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/ownerAgents.check.mjs OUT_DIR
// The host's agents panel lists an admitted Owner's own agents under that person: the approved
// one with Stop and Remove, the one waiting for Approve marked so, neither said to be working or idle.
// Remove first asks, saying only that person can bring the agent back; Cancel keeps it, and
// answering Remove takes it out.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

/** A redraw can replace the element while its shot is taken: find it and try again. */
async function shot(part, name, tries = 5) {
  try { await part.screenshot({ path: join(output, `${name}-${tag}.png`), animations: 'disabled' }); }
  catch (e) { if (tries < 2 || !/not attached/.test(e.message)) throw e; await shot(part, name, tries - 1); }
}

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = new URLSearchParams({ members: '3', owneragent: '1', heldoffer: '1', relay: 'up', silent: '1', update: 'none' });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  const group = page.locator('.owner-agents-group');
  await group.waitFor();
  const owner = (await group.locator('.owner-agents-head .owner-name').innerText()).trim();
  console.log(`Owner: ${JSON.stringify(owner)}`);
  assert.equal(owner, 'Sam Ortiz');
  assert.ok(await group.getByRole('heading', { name: "Sam Ortiz's agents", exact: true }).isVisible());
  assert.equal(await group.locator('.owner-agents-head').count(), 1, "one Owner's group");
  const rows = await group.locator('.owner-agent').allInnerTexts();
  console.log(`Rows: ${JSON.stringify(rows)}`);
  assert.equal(rows.length, 2);
  const [finch, scout] = rows.map((r) => r.replace(/\s+/g, ' ').trim());
  assert.equal(finch, "finch Stop Remove On Sam Ortiz's Mac. Yoke can't see what it's doing yet.");
  assert.equal(scout, 'scout Waiting for your Approve in Share');
  assert.equal(await group.locator('.owner-agent.waiting .owner-agent-remove').count(), 0, 'a waiting agent has no Remove');
  await shot(group, 'owner-agents');
  await shot(page.locator('aside.panel').first(), 'owner-agents-panel');

  // Stop ends what the project's messages have it doing, and leaves it in the project.
  await group.locator('.owner-agent-stop').click();
  await page.getByText(/^Messages from .+ give finch nothing more to do for now\. Anything under way ends once Sam Ortiz's Mac hears\. finch stays in the project\.$/).first().waitFor();
  assert.deepEqual(await page.evaluate(() => window.mockOwnerAgentCalls), [['stop', 'm0', 'finch']]);
  assert.equal(await group.locator('.owner-agent', { hasText: 'finch' }).count(), 1, 'Stop leaves the agent in the project');

  await group.locator('.owner-agent-remove').click();
  const dialog = page.locator('dialog.confirm-dialog');
  await dialog.waitFor();
  const asked = (await dialog.innerText()).replace(/\s+/g, ' ').trim();
  console.log(`Asked: ${JSON.stringify(asked)}`);
  assert.match(asked, /^Remove finch from .+\? finch runs on Sam Ortiz's Mac\. Only Sam Ortiz can bring it back to this project\. You can't add it again yourself\. Cancel Remove$/);
  await shot(dialog, 'owner-agent-remove');
  await dialog.locator('.confirm-dialog-cancel').click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await group.locator('.owner-agent', { hasText: 'finch' }).count(), 1, 'Cancel keeps the agent');

  await group.locator('.owner-agent-remove').click();
  await dialog.locator('.confirm-dialog-yes').click();
  await group.locator('.owner-agent', { hasText: 'finch' }).waitFor({ state: 'detached' });
  assert.deepEqual((await group.locator('.owner-agent .name').allInnerTexts()), ['scout']);

  // Several people: a heading each, on one line inside the panel, with only a long name cut short.
  mockUrl.searchParams.set('manyowners', '1');
  await page.goto(mockUrl.href);
  for (const width of [1280, 700]) {
    await page.setViewportSize({ width, height: 820 });
    const heads = await page.waitForFunction(() => {
      const all = [...document.querySelectorAll('.owner-agents-head')];
      all.at(-1)?.scrollIntoView({ block: 'end' });
      return all.length === 4 && all.every((x) => x.offsetWidth) && all.map((x) => {
        const [name, rest] = ['.owner-name', '.owner-rest'].map((s) => x.querySelector(s));
        return { text: x.querySelector('h2').textContent, cut: !!name && name.scrollWidth > name.clientWidth, height: x.offsetHeight,
          fits: rest.getBoundingClientRect().right <= x.getBoundingClientRect().right + 0.5 };
      });
    }).then((x) => x.jsonValue());
    console.log(`At ${width}px: ${JSON.stringify(heads)}`);
    assert.deepEqual(heads.map((x) => [x.text, x.cut]), [["Maximiliana Featherstonehaugh-Villanueva's agents", true], ["Sam Ortiz's agents (…q7Kd)", false], ["Sam Ortiz's agents (…q9Xw)", false], ['Agents of someone who joined', false]]);
    assert.ok(heads.every((x) => x.fits && x.height <= 28), 'each heading keeps to one line in the panel');
    await shot(group, `owner-agents-several-${width}`);
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
