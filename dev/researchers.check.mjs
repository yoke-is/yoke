// The lead's researchers in the Agents panel of the browser mock.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/researchers.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 760 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    localStorage.setItem('yoke-mock-projects', JSON.stringify([
      { id: '01SEEDLOCAL', name: 'Yoke', folder: '/Users/me/agents/yoke', kitchen: { host: 'local', name: 'yoke' }, chief: 'Dragon' },
    ]));
  });
  await page.goto(`${process.env.YOKE_MOCK_URL}?researchers&calm&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const panel = page.locator('aside.panel');
  await panel.locator('li.agent').nth(3).waitFor();
  // Rows show their task's pill once the task list is read.
  await panel.locator('.task-pill').first().waitFor();
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await panel.screenshot({ path: `${out}/${tag}-researchers.png` });
  const rows = await panel.locator('ul.agents > li.agent').evaluateAll((els) => els.map((el) => {
    const caret = el.querySelector('.caret')?.getAttribute('aria-label') ?? '';
    return { name: el.querySelector('.name')?.textContent ?? '', caret, child: el.classList.contains('agent-child'), pill: !!el.querySelector('.task-pill') };
  }));
  console.log(JSON.stringify(rows));
  if (tag === 'after') {
    // Another person's agents may come before the lead's group; the researchers follow the lead.
    const lead = rows.findIndex((r) => r.name === 'Dragon');
    // A working researcher shows its task, as any agent does; an idle one its name.
    assert.deepEqual(rows.slice(lead, lead + 3).map((r) => r.name || r.caret), ['Dragon', 'Details for researcher 1', 'researcher 2']);
    assert.ok(rows[lead + 1].child && rows[lead + 2].child, 'researchers sit under the lead');
    assert.ok(rows[lead + 1].pill, 'a working researcher shows its task pill');
    const name = panel.locator('li.agent .name', { hasText: 'researcher 2' });
    assert.ok(await name.evaluate((el) => el.scrollWidth <= el.clientWidth), 'researcher 2 is shown whole');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
