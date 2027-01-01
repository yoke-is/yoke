// python3 scripts/check-ui.py -- node dev/agentMarks.check.mjs OUT_DIR
// Closed task rows keep their marks at 16 px and shorten the task id; opening or restoring a row preserves that size.
// So do closed rows with no task, which show the agent's name, however long the name saved for it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { agentRow } from './agentRow.mjs';

const out = process.argv[2] ?? await mkdtemp(join(tmpdir(), 'yoke-agent-marks-'));
const tag = process.env.SHOT_TAG ?? 'after';
await mkdir(out, { recursive: true });
const long = 'task-abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnop';
const retired = 'task-abcdefghijklmnopqrstuvwxyz0123456789reviewer';
const tasks = [
  { id: 'task-a', assignee: 'mock', title: 'Short task id' },
  { id: long, assignee: 'app', title: 'Long task id' },
  { id: retired, assignee: 'reviewer', title: 'Long task id with a retirement mark' },
].map((b) => ({ ...b, status: 'in_progress', issue_type: 'task', priority: 2, size: 'S', labels: [], dependencies: [] }));

// Found and measured in one step: a row found before the panel redraws measures 0 after it.
const measure = (page) => page.evaluate(() => [...document.querySelectorAll('aside.panel li.agent:not(.remote-mac)')].flatMap((row) => {
  const who = row.querySelector(':scope > .who');
  const kind = who?.querySelector('.kind');
  if (!kind) return [];
  const rect = (el) => { const b = el.getBoundingClientRect(); return { width: b.width, height: b.height, left: b.left, right: b.right }; };
  const caret = who.querySelector('.caret');
  const mark = who.querySelector('.mark');
  const pill = who.querySelector(':scope > .task-pill');
  const id = pill?.querySelector('.pill-id');
  return [{ name: caret.getAttribute('aria-label'), kind: rect(kind), mark: mark ? rect(mark) : null,
    caret: rect(caret), pill: pill ? rect(pill) : null,
    id: id ? { text: id.textContent, width: id.clientWidth, full: id.scrollWidth, overflow: getComputedStyle(id).textOverflow } : null }];
}));
const sized = (rows, context) => {
  assert.ok(rows.length > 5, `${context}: both local and remote rows were drawn`);
  assert.ok(rows.some((r) => r.mark), `${context}: a retirement mark was drawn`);
  for (const row of rows) {
    for (const [name, box] of [['kind', row.kind], ['mark', row.mark]]) {
      if (box) assert.ok(Math.abs(box.width - 16) < 0.1 && Math.abs(box.height - 16) < 0.1,
        `${context}: ${row.name} ${name} is ${box.width}×${box.height}, expected 16×16`);
    }
    if (row.pill) assert.ok(row.caret.right <= row.pill.left + 0.1, `${context}: ${row.name} caret overlaps its task pill`);
  }
};

for (const [engineName, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const width of [760, 1440]) await test(`${engineName} ${width}: marks stay fixed beside long task ids`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
      try {
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.route('**/dev/beads.local.json*', (route) => route.fulfill({ json: tasks, headers: { etag: '"agent-marks"' } }));
        const ready = async () => {
          await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
          await agentRow(page, 'app').locator(`.task-pill[data-bead-id="${long}"]`).waitFor();
          await agentRow(page, 'reviewer').locator(`.task-pill[data-bead-id="${retired}"]`).waitFor();
          await page.locator('aside.panel .remote-cook .task-pill').first().waitFor();
          await page.evaluate(() => document.fonts.ready);
        };
        await page.goto(`${process.env.YOKE_MOCK_URL}?remotecooks&update=none`);
        await ready();
        const closed = await measure(page);
        await writeFile(join(out, `${tag}-${engineName}-${width}.json`), JSON.stringify(closed, null, 2));
        await page.screenshot({ path: join(out, `${tag}-${engineName}-${width}-closed.png`) });
        sized(closed, 'closed');
        for (const id of [long, retired]) {
          const label = closed.find((r) => r.id?.text === id)?.id;
          assert.ok(label && label.width < label.full && label.overflow === 'ellipsis', `${id}: the id is shortened with an ellipsis`);
        }
        const app = agentRow(page, 'app');
        await app.locator('.caret').click();
        await app.locator('.caret[aria-expanded="true"]').waitFor();
        sized(await measure(page), 'opened');
        await page.reload();
        await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
        await agentRow(page, 'app').locator('.caret[aria-expanded="true"]').waitFor();
        await page.locator('aside.panel .remote-cook .task-pill').first().waitFor();
        sized(await measure(page), 'restored open');
        await agentRow(page, 'app').locator('.caret').click();
        await ready();
        sized(await measure(page), 'closed again');
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
    for (const width of [760, 1440]) await test(`${engineName} ${width}: marks stay fixed beside long names`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
      try {
        await page.route('**/dev/beads.local.json*', (route) => route.fulfill({ json: [], headers: { etag: '"agent-marks-names"' } }));
        const NAMED = 'aside.panel li.agent:not(.remote-mac) > .who > .caret.agent-pill .name';
        const drawn = async () => {
          await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
          await page.locator('aside.panel .remote-cook .task-pill').first().waitFor();
          await page.evaluate(() => document.fonts.ready);
        };
        await page.goto(`${process.env.YOKE_MOCK_URL}?remotecooks&update=none`);
        await drawn();
        const before = await page.locator(NAMED).count();
        // 40 characters each, saved as Rename and the Concierge's name save them.
        await page.evaluate(async () => {
          const { call } = await import('/src/app.ts');
          const long = (of) => of.toUpperCase().padEnd(40, 'A');
          for (const [id, of] of [['01SEEDLOCAL', 'local'], ['01SEEDREMOTE', 'remote']]) await call('set_chief', { id, chief: long(of) });
          const { agents } = await call('kitchen_status', { id: '01SEEDLOCAL' });
          for (const { name, role } of agents) if (role !== 'sous') await call('set_agent_alias', { id: '01SEEDLOCAL', cook: name, alias: long(name) });
        });
        await page.reload();
        await drawn();
        await page.screenshot({ path: join(out, `${tag}-${engineName}-${width}-names.png`) });
        const rows = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((name) => {
          const kind = name.closest('.caret').querySelector('.kind').getBoundingClientRect();
          return { name: name.textContent, remote: !!name.closest('.remote-cook'), kind: [kind.width, kind.height],
            cut: name.scrollWidth > name.clientWidth && getComputedStyle(name).textOverflow === 'ellipsis' };
        }), NAMED);
        await writeFile(join(out, `${tag}-${engineName}-${width}-names.json`), JSON.stringify(rows, null, 2));
        assert.equal(rows.length, before, 'every named row is still drawn');
        assert.ok(rows.some((r) => r.remote) && rows.some((r) => !r.remote), 'both local and remote rows show a name');
        for (const row of rows) {
          assert.equal(row.name.length, 40, `${row.name} is a long name`);
          assert.ok(row.kind.every((side) => Math.abs(side - 16) < 0.1), `${row.name}: its mark is ${row.kind.join('×')}, expected 16×16`);
          assert.ok(row.cut, `${row.name}: shortened with an ellipsis`);
        }
      } finally { await page.close(); }
    });
  } finally { await browser.close(); }
}
