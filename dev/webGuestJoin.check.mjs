// python3 scripts/check-ui.py -- node dev/webGuestJoin.check.mjs [OUT_DIR]
import { screenshotFolder } from './screenshotFolder.mjs';
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = await screenshotFolder(process.argv[2]);
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=viewer`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.getByPlaceholder('You can view only', { exact: true }).waitFor();
    const result = await page.evaluate(async () => {
      const { BrowserStore } = await import('/src/web/store.ts');
      const { createGuestBridge } = await import('/src/web/tauri.ts');
      const { encode } = await import('/src/web/seal.ts');
      const { state, render } = await import('/src/app.ts');
      const { becomeGuest } = await import('/src/guest.ts');
      const { replaceThread } = await import('/src/chat.ts');
      const store = await BrowserStore.open(indexedDB, 'web-guest-join-evidence');
      const room = 'a'.repeat(32), key = encode(new Uint8Array(32)), sub = 'test-A';
      await store.signIn({ sub, name: 'Sam', signedIn: true });
      const saved = { room, relay: 'https://yoke.is', key, member: 'test-member', name: 'Sam', access: 'viewer', admitted: true,
        events: { e1: { type: 'sent', id: 'unanswered', at: Date.now(), text: 'Still waiting for the owner to answer', to: 'host-project-id', label: 'Concierge', author: { id: 'test-member', name: 'Sam', role: 'guest' } } } };
      await store.write(sub, saved); let calls = 0, closes = 0;
      const bridge = createGuestBridge(store, { fetch: async (url) => { if (!url.endsWith('/api/projects')) calls++; return new Response(JSON.stringify({ error: 'invite_used_or_unknown' }), { status: 403 }); }, token: async () => 'test', socket: () => ({ close: () => { closes++; } }), persist: async () => {}, changed: () => {}, stale: () => {}, now: () => Date.now() }, () => sub, 'https://yoke.is', ['https://yoke.is']);
      await bridge.invoke('guest_open', { room });
      const reopened = await bridge.invoke('guest_join', { link: `https://yoke.is/join/${room}#k=${key}&i=used`, name: 'Sam' });
      const intact = JSON.stringify((await store.rooms(sub))[0]) === JSON.stringify(saved);
      state.projects = await bridge.invoke('list_projects'); state.selected = room; state.view = 'chat';
      becomeGuest(await bridge.invoke('guest_view')); replaceThread(room, await bridge.invoke('chat_history')); render();
      const result = { calls, closes, reopened: reopened.member === saved.member, intact };
      bridge.dispose(); store.db.close(); indexedDB.deleteDatabase('web-guest-join-evidence');
      return result;
    });
    assert.deepEqual(result, { calls: 0, closes: 0, reopened: true, intact: true });
    await page.screenshot({ path: `${out}/guest-rejoin-${name}.png` });
    await page.getByText('Still waiting for the owner to answer', { exact: true }).waitFor({ timeout: 10000 });
    await page.screenshot({ path: `${out}/guest-rejoin-${name}.png` });
    console.log(`${name}: used-invite reopen skips redeem and keeps the real IndexedDB room and open view; unanswered host-project turn visible PASS`);
    await page.close();
  } finally { await browser.close(); }
}
