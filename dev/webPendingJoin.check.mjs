// python3 scripts/check-ui.py -- node dev/webPendingJoin.check.mjs [OUT_DIR]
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
    await page.getByPlaceholder('You can view only').waitFor();
    const result = await page.evaluate(async () => {
      const { BrowserStore } = await import('/src/web/store.ts');
      const { createWebClient } = await import('/src/web/client.ts');
      const { encode, seal } = await import('/src/web/seal.ts');
      const { state, render } = await import('/src/app.ts');
      const { becomeGuest } = await import('/src/guest.ts');
      const { replaceThread } = await import('/src/chat.ts');
      const config = { issuer: 'https://clerk.test', clientId: 'test', relay: 'https://yoke.is', redirect: 'https://app.test/oauth/callback' };
      const session = new Map([['yoke.sub', 'test-A'], ['yoke.refresh', 'test-refresh']]);
      const auth = { session: { getItem: k => session.get(k) ?? null, setItem: (k, v) => session.set(k, v), removeItem: k => session.delete(k) }, channel: null, navigate: () => {}, now: () => Date.now(), fetch: async () => new Response(JSON.stringify({ access_token: `h.${btoa(JSON.stringify({ sub: 'test-A' }))}.s`, refresh_token: 'test-refresh', expires_in: 3600 })) };
      // Only invite redeems count: list_projects also asks the server for this person's projects.
      let redeems = 0; const sockets = [];
      const transport = { fetch: async (url) => { if (String(url).endsWith('/redeem')) redeems++; throw Error('response lost'); }, socket: () => { const socket = { close: () => {}, send: () => {} }; sockets.push(socket); return socket; }, persist: async () => {}, changed: () => {}, now: () => Date.now() };
      let store = await BrowserStore.open(indexedDB, 'pending-reload-evidence');
      await store.signIn({ sub: 'test-A', name: 'Sam', signedIn: true });
      const room = 'e'.repeat(32), bytes = new Uint8Array(32), key = encode(bytes);
      const first = await createWebClient(config, auth, transport, [config.relay], async () => true, store);
      try { await first.invoke('guest_join', { link: `${config.relay}/join/${room}#k=${key}&i=spent`, name: 'Sam' }); } catch { /* The relay joined the member; its answer was lost. */ }
      first.dispose(); store.db.close(); store = await BrowserStore.open(indexedDB, 'pending-reload-evidence');
      const reloaded = await createWebClient(config, auth, transport, [config.relay], async () => true, store);
      // Startup doesn't wait on a pending join's recovery, so its socket opens just after.
      for (let n = 0; n < 200 && sockets.length === 0; n++) await new Promise(resolve => setTimeout(resolve, 10));
      if (sockets.length !== 1) throw Error(`Reload started ${sockets.length} recovery sockets, not 1`);
      sockets[0].onmessage({ data: JSON.stringify({ type: 'hello', member: 'member-A', host: 'host', admitted: true, access: 'viewer' }) });
      const event = { type: 'sent', id: 'recovered', at: Date.now(), text: 'Recovered after reloading the browser client', to: 'host-project', label: 'Concierge' };
      sockets[0].onmessage({ data: JSON.stringify({ type: 'event', from: 'host', seq: 1, body: seal(bytes, 'host', 'event', room, 'e1', new TextEncoder().encode(JSON.stringify(event))) }) });
      for (let n = 0; n < 100 && !(await store.rooms('test-A'))[0]?.events?.e1; n++) await new Promise(resolve => setTimeout(resolve, 10));
      state.projects = await reloaded.invoke('list_projects'); state.selected = room; state.view = 'chat';
      becomeGuest(await reloaded.invoke('guest_view')); replaceThread(room, await reloaded.invoke('chat_history')); render();
      const saved = (await store.rooms('test-A'))[0], answer = { redeems, member: saved.member, hasSecret: !!saved.secret, keyKept: saved.key === key };
      reloaded.dispose(); store.db.close(); indexedDB.deleteDatabase('pending-reload-evidence'); return answer;
    });
    assert.deepEqual(result, { redeems: 1, member: 'member-A', hasSecret: false, keyKept: true });
    await page.getByText('Recovered after reloading the browser client', { exact: true }).waitFor();
    await page.screenshot({ path: `${out}/pending-reload-${name}.png` });
    console.log(`${name}: whole-client reload recovers pending room, key and chat with no second redeem PASS`);
  } finally { await browser.close(); }
}
