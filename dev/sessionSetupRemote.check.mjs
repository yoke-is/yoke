// Headless look at a connected session's setup for a project here and one on another Mac.
//   python3 scripts/check-ui.py -- node dev/sessionSetupRemote.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  const texts = {};
  for (const [id, host] of [['01SEEDLOCAL', 'here'], ['01SEEDREMOTE', 'imac']]) {
    await page.evaluate(async (id) => {
      const { sessionSetup } = await import('/src/components/sessionMembers.ts');
      const p = { id, name: 'P', folder: '/p', kitchen: { host: id === '01SEEDLOCAL' ? 'local' : 'imac', name: 'k' } };
      const box = document.createElement('dialog');
      box.className = 'modal';
      box.id = 'shot';
      box.append(sessionSetup(p, 'Dragon'));
      document.getElementById('shot')?.remove();
      document.body.append(box);
      box.showModal();
    }, id);
    await page.locator('#shot code').waitFor();
    texts[host] = await page.locator('#shot').innerText();
    await page.locator('#shot').screenshot({ path: `${out}/session-setup-${host}.png` });
  }
  assert.match(texts.imac, /ssh -T -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o StrictHostKeyChecking=yes -- imac /);
  assert.match(texts.imac, /reaches the project on imac through Yoke’s SSH connection/);
  assert.doesNotMatch(texts.here, /ssh/);
  console.log(JSON.stringify(texts, null, 1));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
