// python3 scripts/check-ui.py --base origin/main -- node dev/webOwnerJoin.check.mjs OUT_DIR
// Someone who joins a project from the web app as an Owner, while its swarm isn't open and nothing
// was said in the last day: the chat says where it begins and the panel that the agents aren't
// running, in Chromium and WebKit, through the web app's own bridge and store.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'web-owner-join-'));
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const check = async (name, engine) => {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=owner`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => {
      const { BrowserStore } = await import('/src/web/store.ts');
      const { createGuestBridge } = await import('/src/web/tauri.ts');
      const { encode } = await import('/src/web/seal.ts');
      const { state, render } = await import('/src/app.ts');
      const { becomeGuest } = await import('/src/guest.ts');
      const { replaceThread } = await import('/src/chat.ts');
      const store = await BrowserStore.open(indexedDB, 'web-owner-join-check');
      const room = 'b'.repeat(32), sub = 'test-B';
      await store.signIn({ sub, name: 'Sam', signedIn: true });
      await store.write(sub, { room, relay: 'https://yoke.is', key: encode(new Uint8Array(32)), member: 'test-member', name: 'Sam', access: 'owner', admitted: true, events: {},
        agents: { kitchen_id: '', agents: [], chief: 'Robin', host: { name: 'Ana', photo: null }, closed: true } });
      const bridge = createGuestBridge(store, { fetch: async () => new Response('{}', { status: 503 }), token: async () => 'test', socket: () => ({ close: () => {} }), persist: async () => {}, changed: () => {}, stale: () => {}, now: () => Date.now() }, () => sub, 'https://yoke.is', ['https://yoke.is']);
      await bridge.invoke('guest_open', { room });
      // From here the page asks the web app's bridge, as app.yoke.is does.
      window.__TAURI_INTERNALS__.invoke = (cmd, args) => bridge.invoke(cmd, args);
      state.projects = await bridge.invoke('list_projects'); state.selected = room; state.view = 'chat';
      becomeGuest(await bridge.invoke('guest_view')); replaceThread(room, await bridge.invoke('chat_history'));
      state.status.set(room, await bridge.invoke('kitchen_status', { id: room }).catch((e) => e));
      render();
    });
    const panel = page.locator('aside.panel').filter({ has: page.locator('.panel-head') }).first();
    await panel.waitFor();
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(out, `${name}${tag}.png`) });
    assert.match(await panel.innerText(), /This project's agents aren't running right now\./);
    assert.doesNotMatch(await panel.innerText(), /unavailable|Not seen yet|Check /);
    await page.getByText("Chat here starts at most a day before this device first connected. Anything earlier stays with the host.", { exact: true }).waitFor({ timeout: 2000 });
    console.log(`${name}: OK`);
  } finally {
    await browser.close();
  }
};
await Promise.all([check('chromium', chromium), check('webkit', webkit)]);
console.log('Screenshots:', out);
