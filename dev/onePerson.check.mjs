// Headless check: People shows the host once, with the agents added under their sign-in, under an
// earlier account of theirs and under this Mac's account. Someone with another account stays apart,
// even with the name they signed in by, and is called a nonmember only when they are one. No role line says
// which Mac runs the project.
//   python3 scripts/check-ui.py --base origin/main -- node dev/onePerson.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?macs&namesake&signedin&firstsignin&update=none&silent=1`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'people' }));
  await page.locator('section.dir-person', { hasText: 'Noor Aziz' }).waitFor();
  await page.locator('section.dir-person .dir-agent-count', { hasText: 'agents' }).first().waitFor();
  await page.screenshot({ path: `${out}/one-person-${tag}.png` });
  const people = await page.locator('section.dir-person').evaluateAll((els) => els.map((el) => [
    el.querySelector('h2').textContent.includes('(you)'),
    el.getAttribute('aria-label'),
    el.querySelector('.dir-agent-count').textContent,
    (el.querySelector('.dir-roles') ?? el.querySelector('p')).textContent,
  ]));
  console.log(tag, JSON.stringify(people, null, 1));
  const nonmember = 'Not a member of this project; their agents are in it.';
  assert.deepEqual(people, [
    [true, 'Me', '4 agents', 'Owner in Yoke: manages the project and approves what ships'],
    [false, 'Marlow', '1 agent', nonmember],
    [false, 'Noor Aziz', '2 agents', nonmember],
  ]);
  await page.locator('section.dir-person .dir-agent-count').first().click();
  await page.locator('main.person-page .dir-agent').first().waitFor();
  assert.deepEqual(await page.locator('main.person-page .dir-agent-name').allTextContents(), ['AD', 'hazel', 'maple', 'otter']);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
