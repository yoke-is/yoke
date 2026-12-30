// python3 scripts/check-ui.py -- node dev/mockOwnerId.check.mjs
// In a joined guest's window, the host's agents carry the host's account id, as the app records an
// owner who isn't on this Mac, and the guest view's host_id names that id. Without it the People
// directory files the host's agents by name alone, which hides a check of the id path.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const { hostId, owners } = await page.evaluate(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const { rooms: [view] } = await invoke('app_mode');
    const status = await invoke('kitchen_status', { id: view.room });
    return { hostId: view.host_id, owners: status.agents.filter((a) => a.owner?.name === 'DROdio').map((a) => ({ agent: a.name, ...a.owner })) };
  });
  assert.equal(hostId, 'host-me');
  assert.deepEqual(owners.map((o) => o.agent), ['sous', 'app', 'mock'], "the owner's seeded agents are listed");
  for (const o of owners) assert.equal(o.user_id, hostId, `${o.agent}'s owner carries the owner's id: ${JSON.stringify(o)}`);
  console.log(`ok: ${owners.length} of the host's agents carry host_id ${hostId}`);
} finally {
  await browser.close();
}
