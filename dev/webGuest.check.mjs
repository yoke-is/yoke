// python3 scripts/check-ui.py -- node dev/webGuest.check.mjs [OUT_DIR]
import { screenshotFolder } from './screenshotFolder.mjs';
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = await screenshotFolder(process.argv[2]);
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport });
      await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=viewer`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const result = await page.evaluate(async () => {
        const { BrowserStore } = await import('/src/web/store.ts');
        const store = await BrowserStore.open(indexedDB, 'web-guest-evidence');
        await store.signIn({ sub: 'test-A', name: 'Test Person', signedIn: true });
        await store.write('test-A', { room: 'test-room', relay: 'https://yoke.is', key: 'mock-key', member: 'test-member', name: 'Mock project', events: { e1: { text: 'private' } } });
        await store.signOut('test-A');
        const snapshot = await store.snapshot(); store.db.close();
        return { signedIn: snapshot.record.signedIn, events: snapshot.rooms[0].events, keyKept: snapshot.rooms[0].key === 'mock-key' };
      });
      assert.equal(result.signedIn, false); assert.equal(result.events, undefined); assert.equal(result.keyKept, true);
      await page.screenshot({ path: `${out}/guest-${name}-${viewport.width}.png` });
      console.log(`${name} ${viewport.width}x${viewport.height}: real IndexedDB purge PASS; shared mock guest captured`);
      await page.close();
    }
  } finally { await browser.close(); }
}
