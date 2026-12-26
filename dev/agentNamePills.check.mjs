// Headless check that an agent's @name is a pill wherever a message or Yoke's own line names it: a
// person's message in the channel, an agent's answer and Yoke's "is on it" line in the open thread,
// for an agent here and for one that has left, whose pill opens nothing. A given name with a space is
// that agent's, though its first word is another agent's own name.
//   python3 scripts/check-ui.py --base origin/main -- node dev/agentNamePills.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { ID, openReplies, record } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?calm&silent`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const here = await page.evaluate(async (id) => (await import('/src/app.ts')).state.status.get(id).agents.find((a) => a.role !== 'sous').name, ID);
    const at = Date.now() - 60_000;
    const receipt = (id, who, n) => ({ type: 'reply', id, at: at + n, file: `${id}.1.md`, seq: 1, is_final: false, text: `<!-- yoke:front-desk-receipt -->@${who} is on it.` });
    await record(page, { type: 'agent_chat', id: 'NPT', at: at - 2, activity: 'ticket', from: { name: 'AD', project: ID }, to: { name: 'willow', project: ID }, text: 'Look into it' });
    await record(page, { type: 'sent', id: 'NP1', at, to: ID, label: 'AD', text: `Can @${here} and @willow find why the build is slow? Not @nobody.` });
    await record(page, receipt('NP1', here, 1));
    await record(page, { ...receipt('NP1', 'willow', 2), file: 'NP1.2.md', seq: 2 });
    await record(page, { type: 'reply', id: 'NP1', at: at + 3, file: 'NP1.md', seq: null, is_final: true, text: `The cache was off. @willow found it and @${here} turned it on.` });
    const panel = await openReplies(page, 'why the build is slow');
    await panel.locator('.reply-body', { hasText: 'The cache was off' }).waitFor();
    await page.waitForTimeout(1500);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: `${out}/agent-name-pills-${name}-${tag}.png` });
    const names = (l) => l.locator('.agent-pill .agent-name').allTextContents();
    const channel = page.locator('.thread .msg.me', { hasText: 'why the build is slow' }).filter({ visible: true }).first();
    const lines = panel.locator('.working.note', { hasText: 'is on it' });
    const seen = { channel: await names(channel), lines: await names(lines), answer: await names(panel.locator('.reply-body', { hasText: 'The cache was off' })), linesInChannel: await page.locator('.working.note', { hasText: 'is on it' }).count() - await lines.count() };
    console.log(name, JSON.stringify(seen));
    assert.deepEqual(seen.channel, [`@${here}`, '@willow']);
    assert.deepEqual(seen.lines, [`@${here}`, '@willow']);
    assert.deepEqual(seen.answer, ['@willow', `@${here}`]);
    assert.equal(await lines.first().innerText().then((t) => t.replace(/\s+/g, ' ').trim()), `@${here} is on it.`);
    // The pill in Yoke's line looks as the one in a message does.
    const look = (l) => l.first().evaluate((e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.boxShadow, s.color, s.padding, s.borderRadius, s.fontFamily, s.fontSize, s.display]; });
    for (const kind of ['button', 'span']) assert.deepEqual(await look(lines.locator(`${kind}.agent-pill`)), await look(panel.locator(`.reply-body ${kind}.agent-pill`)), `the ${kind} pill`);
    // The pill sits in the line's own text, no taller than the pill in a message.
    const box = await lines.first().boundingBox();
    assert.ok(box.height <= 26, `the line is one line tall, not ${box.height}px`);
    assert.equal(await page.locator('span.agent-pill', { hasText: 'willow' }).count() > 0, true);
    assert.equal(await page.locator('button.agent-pill', { hasText: 'willow' }).count(), 0, 'one that left opens nothing');
    await lines.locator('button.agent-pill').click();
    const opened = page.locator('aside.side-panel[data-panel="agent"]');
    await opened.waitFor({ timeout: 5000 });
    assert.equal(await opened.locator('.side-panel-head h3').innerText(), here);
    await page.evaluate(async ({ id, here }) => {
      const { agents } = await import('/src/agents.ts');
      agents.aliases[id] = { ...agents.aliases[id], willow: `${here} Helper` };
    }, { id: ID, here });
    await record(page, { type: 'sent', id: 'NP2', at: at + 10, to: ID, label: 'AD', text: `Is the cache fix in? Ask @${here} Helper, or @${here}.` });
    const second = page.locator('.thread .msg.me', { hasText: 'Is the cache fix in' }).filter({ visible: true }).first();
    await second.waitFor();
    await second.screenshot({ path: `${out}/agent-name-spaced-${name}-${tag}.png` });
    assert.deepEqual(await names(second), [`@${here} Helper`, `@${here}`]);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
console.log('ok');
