// npm run build:web && node dev/webShell.check.mjs [OUT_DIR]
import { screenshotFolder } from './screenshotFolder.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { webBuild } from './webBuild.mjs';

const dist = webBuild();
const { relay, issuer } = WEB_ORIGINS.production;
const room = 'a'.repeat(32);
const member = 'browser-smoke-member';
const person = { sub: 'browser-smoke-person', name: 'Sam Rivera' };
const key = Buffer.alloc(32);
const bead = {
  id: 'smoke-1', title: 'Sketch the guest welcome', description: 'Collect ideas for the project.',
  status: 'open', issue_type: 'task', priority: 2, assignee: null, labels: [],
  parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null,
};
const epic = { ...bead, id: 'smoke-2', title: 'Welcome browser guests', issue_type: 'epic' };

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ico': 'image/x-icon',
};

async function asset(request) {
  const pathname = decodeURIComponent(new URL(request.url ?? request).pathname);
  const file = resolve(dist, `.${pathname}`);
  if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
  try {
    const body = await readFile(file);
    return new Response(request.method === 'HEAD' ? null : body, {
      headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' },
    });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return new Response('Not found', { status: 404 });
  }
}

const env = {
  RELAY_ORIGIN: relay,
  CLERK_ISSUER: issuer,
  CLERK_CLIENT_ID: 'public-smoke-client',
  ASSETS: { fetch: asset },
};
const server = createServer(async (input, output) => {
  try {
    const request = new Request(new URL(input.url, origin), { method: input.method, headers: input.headers });
    const response = await worker.fetch(request, env);
    output.writeHead(response.status, Object.fromEntries(response.headers));
    output.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    output.writeHead(500);
    output.end('Could not serve the built web shell');
  }
});

// Fixed mock message ids and nonces are only for this synthetic room and key.
function hostFrame(type, seq, value, under = key) {
  const id = `e${seq}`;
  const nonce = Buffer.alloc(24, seq);
  const aad = Buffer.from(`yoke-room-v2\0host\0${type}\0${room}\0${id}`);
  const encrypted = xchacha20poly1305(under, nonce, aad).encrypt(Buffer.from(JSON.stringify(value)));
  return { type, seq, from: 'smoke-host', body: `${id}.v2.${Buffer.concat([nonce, encrypted]).toString('base64url')}` };
}

const libraryItem = {
  id: '01JFDEMQ000000000000000001', kind: 'text', title: 'Launch checklist', mime: 'text/plain', size: 24,
  excerpt: 'Pack the sketches first.', file: '01JFDEMQ000000000000000001.txt', added_by: 'Margo', added_at: 1765800000000,
};

// The host's answer to a guest's Library ask, or null for any other frame.
function libraryReply(frame) {
  if (frame.type !== 'presence' || !frame.body.startsWith('lib-')) return null;
  const [id, , sealed] = frame.body.split('.');
  // A guest says it came with `lib-here` (GUEST_HERE in src/web/guest.ts): that asks nothing.
  if (id === 'lib-here') return null;
  const raw = Buffer.from(sealed, 'base64url');
  const aad = sender => Buffer.from(`yoke-room-v2\0${sender}\0presence\0${room}\0${id}`);
  const part = JSON.parse(Buffer.from(xchacha20poly1305(key, raw.subarray(0, 24), aad('guest')).decrypt(raw.subarray(24))));
  const ask = JSON.parse(Buffer.from(part.data, 'base64'));
  const [header, body] = ask.op === 'list' ? [{ op: 'items', items: [libraryItem] }, ''] : [{ op: 'content', mime: 'text/plain' }, libraryItem.excerpt];
  const answer = { req: part.req, recipient: part.recipient, part: 0, parts: 1, data: Buffer.from(`${JSON.stringify(header)}\n${body}`).toString('base64') };
  const nonce = randomBytes(24);
  const encrypted = xchacha20poly1305(key, nonce, aad('host')).encrypt(Buffer.from(JSON.stringify(answer)));
  return { type: 'presence', from: 'smoke-host', to: member, body: `${id}.v2.${Buffer.concat([nonce, encrypted]).toString('base64url')}` };
}

function heartbeat() {
  const nonce = randomBytes(24);
  const encrypted = xchacha20poly1305(key, nonce, Buffer.from(`yoke-room-v2\0host\0presence\0${room}\0host`)).encrypt(Buffer.from(JSON.stringify({ host: 'online', libraryUnicast: true })));
  return { type: 'presence', from: 'smoke-host', body: `host.v2.${Buffer.concat([nonce, encrypted]).toString('base64url')}` };
}

async function mockNetwork(context, board = [bead, epic], access = 'viewer', agents, more = []) {
  const unexpected = [];
  const calls = { grants: [], redeem: 0, socket: 0, sent: [] };
  const cors = {
    'access-control-allow-origin': origin,
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  };
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) return route.continue();
    if ((url.origin === issuer || url.origin === relay) && request.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: cors });
    }
    if (url.origin === issuer && url.pathname === '/oauth/token' && request.method() === 'POST') {
      calls.grants.push(new URLSearchParams(request.postData()).get('grant_type'));
      const claims = Buffer.from(JSON.stringify({ sub: person.sub })).toString('base64url');
      return route.fulfill({
        headers: cors,
        json: { access_token: `smoke.${claims}.test`, refresh_token: 'smoke-refresh-test', expires_in: 3600 },
      });
    }
    if (url.origin === issuer && url.pathname === '/oauth/userinfo') return route.fulfill({ headers: cors, json: person });
    if (url.origin === relay && url.pathname === '/sign-in') {
      const authorize = new URL(url.searchParams.get('resume'));
      const callback = new URL(authorize.searchParams.get('redirect_uri'));
      assert.equal(callback.origin, origin);
      callback.searchParams.set('code', 'smoke-code');
      callback.searchParams.set('state', authorize.searchParams.get('state'));
      // WebKit can't fulfil a routed request with a redirect, so a page sends the browser on instead.
      return route.fulfill({ contentType: 'text/html', body: `<meta http-equiv="refresh" content="0;url=${callback.href.replaceAll('&', '&amp;')}">` });
    }
    if (url.origin === relay && url.pathname === '/api/projects') return route.fulfill({ headers: cors, json: { projects: [], invites: [] } });
    if (url.origin === relay && url.pathname === '/api/health') return route.fulfill({ headers: cors, json: { protocol: 2 } });
    if (url.origin === relay && url.pathname === `/api/rooms/${room}/redeem` && request.method() === 'POST') {
      calls.redeem++;
      return route.fulfill({ headers: cors, json: { member, name: person.name, role: access, admitted: true } });
    }
    unexpected.push(`${url.origin}${url.pathname}`);
    return route.abort();
  });
  await context.routeWebSocket(`${relay.replace(/^http/, 'ws')}/api/rooms/${room}/ws`, (socket) => {
    socket.onMessage((message) => {
      const sent = JSON.parse(String(message));
      calls.sent.push(sent);
      const reply = libraryReply(sent);
      if (reply) socket.send(JSON.stringify(reply));
      if (sent.type !== 'auth') return;
      calls.socket++;
      const hello = { type: 'hello', member, host: 'smoke-host', admitted: true, access, dm: true };
      const event = { type: 'posted', id: 'smoke-message', at: Date.now(), file: 'welcome.md', text: 'Welcome to the project, Sam.' };
      for (const frame of [hello, heartbeat(), hostFrame('event', 1, event), hostFrame('beads', 2, { beads: board }), ...(agents ? [hostFrame('agents', 3, agents), hostFrame('event', 4, { ...event, id: 'smoke-ref', text: `Start from lib-${libraryItem.id}` })] : []), ...more]) {
        socket.send(JSON.stringify(frame));
      }
    });
  });
  return { unexpected, calls };
}

// Adds the page's uncaught errors to `errors`, but for one line that isn't one. The app asks the relay
// for its health as it starts. When this check leaves the page just before that, WebKit refuses to
// start a request for a page that is going away and logs this line, which Playwright reports as a page
// error; the app catches the failure (`relay_up` in src/web/tauri.ts). An answer that CORS really
// refuses gives the same message with an empty stack, so it still counts.
function collectErrors(page, errors) {
  const leaving = `Fetch API cannot load ${relay}/api/health due to access control checks.\n`;
  page.on('pageerror', error => { if (!error.stack.startsWith(leaving)) errors.push(error.message); });
}

async function checkMissingTask(browser, name) {
  // This room has no cached tasks and its board stays empty after reconnect.
  const context = await browser.newContext();
  try {
    const { calls } = await mockNetwork(context, []);
    const page = await context.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: /^Join project/ }).waitFor();
    await page.evaluate(() => sessionStorage.setItem('yoke.pkce', JSON.stringify({ state: 'smoke-state', verifier: 'v'.repeat(43) })));
    await page.goto(`${origin}/oauth/callback?code=smoke-code&state=smoke-state`);
    await page.locator('.app-bar').waitFor();
    await page.goto(`${origin}/join/${room}#k=${key.toString('base64url')}&i=smoke-invite&r=viewer&relay=${relay}`);
    await page.locator('main.chat').getByText('Welcome to the project, Sam.', { exact: true }).waitFor();
    await page.goto(`${origin}/#${new URLSearchParams({ room, kind: 'task', id: bead.id })}`);
    await page.locator('main.board').waitFor();
    await page.getByRole('status').getByText("This item isn't available in the project.", { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(calls.redeem, 1, 'opening the missing task never redeems another invite');
    console.log(`${name}: a saved room with an empty board reports its shared task as unavailable.`);
  } finally {
    await context.close();
  }
}

async function checkMentionMenu(browser, name, dir, viewport) {
  // A Collaborator, since a Viewer can't write.
  const context = await browser.newContext({ viewport });
  try {
    const { unexpected } = await mockNetwork(context, [bead, epic], 'collaborator', { chief: 'AD', agents: [{ name: 'sous', role: 'sous', state: 'idle' }, { name: 'marble', role: 'eng', state: 'idle' }] });
    const page = await context.newPage();
    const errors = [];
    collectErrors(page, errors);
    await page.goto(origin);
    await page.getByRole('button', { name: /^Join project/ }).waitFor();
    await page.evaluate(() => sessionStorage.setItem('yoke.pkce', JSON.stringify({ state: 'smoke-state', verifier: 'v'.repeat(43) })));
    await page.goto(`${origin}/oauth/callback?code=smoke-code&state=smoke-state`);
    await page.locator('.app-bar').waitFor();
    await page.goto(`${origin}/join/${room}#k=${key.toString('base64url')}&i=smoke-invite&r=collaborator&relay=${relay}`);
    // The newer of the two posts: the welcome before it folds under one line.
    await page.locator('main.chat').getByText(/^Start from/).waitFor();
    assert.deepEqual(await page.locator('.discuss-views button').allTextContents(), ['Chat'], 'Discuss has no Sketch in a browser, which has nowhere to keep one');
    const text = page.locator('.vc-box .vc-text');
    await text.click();
    await text.pressSequentially('@');
    const titles = page.locator('.mentions .mention-group-title');
    await titles.filter({ hasText: 'Library' }).waitFor();
    // Crossing the phone width draws the window again, which takes the message box out and puts it back.
    for (const width of [viewport.width < 600 ? 1280 : 390, viewport.width]) {
      await page.setViewportSize({ ...viewport, width });
      await page.locator(width < 600 ? '.window.compact-guest' : '.window:not(.compact-guest)').waitFor();
      assert.ok(await page.locator('.mentions').isVisible(), 'the menu stays open through a redraw');
    }
    const groups = await titles.allTextContents();
    console.log(`${name} ${viewport.width} groups for @:`, JSON.stringify(groups));
    assert.deepEqual(groups, ['People', 'Agents', 'Chats', 'Epics', 'Tasks', 'Library']);
    const box = await page.locator('.mentions').boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width, 'the menu fits the window');
    await page.screenshot({ path: `${dir}/${viewport.width}x${viewport.height}-mention-menu.png` });
    await text.pressSequentially('sketch');
    assert.deepEqual(await titles.allTextContents(), ['Tasks'], 'typing narrows every group');
    await page.screenshot({ path: `${dir}/${viewport.width}x${viewport.height}-mention-filtered.png` });
    await page.keyboard.press('Enter');
    await page.locator('.task-mentions .bead-pill').waitFor();
    await text.pressSequentially('@gen');
    await page.locator('.mentions .mention-row[data-kind="chats"]').click();
    assert.match(await text.evaluate(e => e.value), /#General $/);
    await text.pressSequentially('@launch');
    await page.locator('.mentions .mention-row[data-kind="library"]', { hasText: 'Launch checklist' }).waitFor();
    await page.keyboard.press('Enter');
    assert.match(await text.evaluate(e => e.value), new RegExp(`lib-${libraryItem.id} $`));
    await page.locator('main.chat .lib-pill', { hasText: 'Launch checklist' }).waitFor();
    await page.screenshot({ path: `${dir}/${viewport.width}x${viewport.height}-library-pill.png` });
    // On a phone the project's pages are in the drawer the Projects button opens.
    if (viewport.width < 600) await page.getByRole('button', { name: 'Projects', exact: true }).click();
    await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
    await page.locator('main.library .lib-item', { hasText: 'Launch checklist' }).waitFor();
    await page.locator('main.library').getByRole('button', { name: 'Expanded' }).click();
    await page.locator('main.library .lib-preview.text', { hasText: 'Pack the sketches first.' }).waitFor();
    assert.equal(await page.locator('main.library .lib-adders').count(), 0, 'the web app only reads the Library');
    await page.screenshot({ path: `${dir}/${viewport.width}x${viewport.height}-library.png` });
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
  } finally {
    await context.close();
  }
}

// What a guest's frame says, opened as the host would.
function guestSaid(frame) {
  const [id, , sealed] = frame.body.split('.');
  const raw = Buffer.from(sealed, 'base64url');
  const aad = Buffer.from(`yoke-room-v2\0guest\0${frame.type}\0${room}\0${id}`);
  return JSON.parse(Buffer.from(xchacha20poly1305(key, raw.subarray(0, 24), aad).decrypt(raw.subarray(24))));
}

async function checkChannels(browser, name, dir, viewport) {
  const phone = viewport.width < 600;
  const context = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone });
  try {
    const plansKey = Buffer.alloc(32, 5), hiringKey = Buffer.alloc(32, 6);
    const sent = (id, text, channel) => ({ type: 'sent', id, at: Date.now(), text, to: 'P', label: 'Concierge', author: { role: 'host', name: 'Margo' }, ...(channel ? { channel } : {}) });
    const { calls, unexpected } = await mockNetwork(context, [bead, epic], 'collaborator', { chief: 'AD', host: { name: 'Margo' }, agents: [{ name: 'sous', role: 'sous', state: 'idle' }, { name: 'marble', role: 'eng', state: 'idle' }] }, [
      hostFrame('event', 5, sent('in-launch', 'Launch is Thursday.', 'c-launch')),
      hostFrame('channel', 6, sent('in-plans', 'Let us settle the icon.'), plansKey),
      hostFrame('channel', 7, sent('in-hiring', 'Candidates for the support role.'), hiringKey),
      hostFrame('dm', 8, { kind: 'channels', from: 'smoke-host', to: member, keys: { 'c-plans': [plansKey.toString('base64url')] }, shared: {
        channels: [{ id: 'c-launch', name: 'launch', at: 1 }, { id: 'c-plans', name: 'plans', at: 2, people: [member, 'bo'] }], names: { [member]: person.name, bo: 'Bo' } } }),
    ]);
    // The first try to join is turned away, so the link waits in the Join form and Join tries it again.
    let refused = 0;
    await context.route(`${relay}/api/rooms/${room}/redeem`, route => {
      if (route.request().method() !== 'POST' || refused++) return route.fallback();
      return route.fulfill({ status: 403, headers: { 'access-control-allow-origin': origin }, json: { error: 'not_member' } });
    });
    const page = await context.newPage();
    // Every state the page is in between two pieces of work, while General is open: a message the
    // channel list files elsewhere must not be there, and the private one never.
    await page.addInitScript(() => {
      window.misfiled = [];
      new MutationObserver(() => {
        const said = document.querySelector('main.chat .thread')?.textContent ?? '';
        const listed = !!document.querySelector('.channels [data-channel="c-launch"]');
        if (listed && said.includes('Launch is Thursday.')) window.misfiled.push('launch');
        if (said.includes('Let us settle the icon.')) window.misfiled.push(listed ? 'private' : 'private, before the list');
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    const errors = [];
    collectErrors(page, errors);
    await page.goto(origin);
    await page.getByRole('button', { name: /^Join project/ }).waitFor();
    await page.evaluate(() => sessionStorage.setItem('yoke.pkce', JSON.stringify({ state: 'smoke-state', verifier: 'v'.repeat(43) })));
    await page.goto(`${origin}/oauth/callback?code=smoke-code&state=smoke-state`);
    await page.locator('.app-bar').waitFor();
    await page.goto(`${origin}/join/${room}#k=${key.toString('base64url')}&i=smoke-invite&r=collaborator&relay=${relay}`);
    // On a slow computer the gap between two draws is long enough to see.
    const slow = name === 'chromium' ? await context.newCDPSession(page) : null;
    await slow?.send('Emulation.setCPUThrottlingRate', { rate: 20 });
    await page.getByRole('button', { name: /^Join(?: project)?$/i }).click();
    const thread = page.locator('main.chat .thread'), list = page.getByRole('navigation', { name: 'Channels' });
    const shot = view => page.screenshot({ path: `${dir}/${viewport.width}x${viewport.height}-channels-${view}.png` });
    // The newer of the two posts, as above.
    await thread.getByText(/^Start from/).waitFor();
    await list.locator('[data-channel="c-plans"]').waitFor();
    assert.deepEqual(await list.locator('.channel-name').allTextContents(), ['plans', 'General', 'launch']);
    assert.equal(await list.locator('.group-list [data-channel="c-plans"]').count(), 1, 'a channel for chosen people is a group');
    assert.equal(await list.locator('.channel-add').count(), 0);
    // Long enough for a redraw that waits for a still page (`whenStill` in src/scrollStill.ts).
    await page.waitForTimeout(1_000);
    assert.deepEqual(await page.evaluate(() => window.misfiled), [], 'General never holds a message of another channel');
    for (const text of ['Launch is Thursday.', 'Let us settle the icon.']) assert.equal(await thread.getByText(text).count(), 0, `General doesn't show "${text}"`);
    await slow?.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await shot('general');
    // A redraw takes the sidebar and header out before it puts the new ones in. The chat must hold its
    // cell meanwhile: laid out in the sidebar's, it is a sliver for a moment, and WebKit can report
    // that size and stop with a "ResizeObserver loop" error.
    if (!phone) {
      const [before, alone] = await page.evaluate(() => {
        const main = document.querySelector('.window > main.chat'), others = [...main.parentElement.children].filter(e => e !== main);
        const place = () => { const { x, y, width, height } = main.getBoundingClientRect(); return { x, y, width, height }; };
        const before = place(), next = others.map(e => e.nextSibling);
        others.forEach(e => e.remove());
        const alone = place();
        for (let i = others.length; i--;) main.parentElement.insertBefore(others[i], next[i]);
        return [before, alone];
      });
      assert.ok(before.width > 600, `the chat has the window's middle column, not ${before.width}px`);
      assert.deepEqual(alone, before, 'the chat stays in its place while the panes around it are replaced');
    }
    if (phone) {
      // Found and measured in one step: a redraw replaces the rows, and one replaced in between has no box.
      const heights = await page.evaluate(() => [...document.querySelectorAll('.channels .channel-row')].map(row => row.getBoundingClientRect().height));
      assert.equal(heights.length, 3);
      assert.ok(heights.every(height => height >= 44), `a channel is a 44px tap target, not ${heights}`);
    }
    await list.locator('[data-channel="c-plans"]').click();
    await thread.getByText('Let us settle the icon.').waitFor();
    assert.equal(await thread.getByText('Launch is Thursday.').count(), 0);
    await shot('private');
    await list.locator('[data-channel="c-launch"]').click();
    await thread.getByText('Launch is Thursday.').waitFor();
    const box = page.getByRole('textbox', { name: 'Message', exact: true });
    await box.fill('The pricing page is ready to check.');
    await box.press('Enter');
    await thread.getByText('The pricing page is ready to check.').waitFor();
    await shot('sent');
    const said = calls.sent.filter(f => f.type === 'send').map(guestSaid);
    assert.deepEqual(said.map(({ text, channel }) => ({ text, channel })), [{ text: 'The pricing page is ready to check.', channel: 'c-launch' }]);
    await list.locator('[data-channel="general"]').click();
    await thread.getByText('The pricing page is ready to check.').waitFor({ state: 'detached' });
    assert.equal(await page.getByText('support role').count(), 0, 'a channel they are not in never shows');
    const reads = calls.sent.filter(f => f.type === 'dm').map(f => ({ to: f.to, ...guestSaid(f) }));
    assert.deepEqual(reads, [{ to: 'smoke-host', kind: 'reads', from: member, browser: true }]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing runs off the window');
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
    console.log(`${name} ${viewport.width}: channels listed, a private one opened, and a message sent in launch says so.`);
  } finally {
    await context.close();
  }
}

async function openCanvas(page, panelAsset, styleAsset) {
  // The existing browser transport has no live-canvas commands. Mount the built CanvasPanel
  // using its LivePanel boundary, leaving the actual panel, editor and CSS under the page's CSP.
  await page.evaluate(async ({ panelAsset, styleAsset, room, bead }) => {
    if (styleAsset) {
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = styleAsset;
      const ready = new Promise((resolve, reject) => { link.onload = resolve; link.onerror = reject; });
      document.head.append(link);
      await ready;
    }
    const module = await import(panelAsset);
    // Rollup can wrap a dynamic import's public names in a nested namespace.
    const CanvasPanel = module.CanvasPanel ?? Object.values(module).find(value => value?.CanvasPanel)?.CanvasPanel;
    if (!CanvasPanel) throw Error('The built CanvasPanel was not exported');
    const live = {
      async initial() {
        return JSON.stringify({
          type: 'excalidraw',
          elements: [{
            id: 'welcome-sketch', type: 'rectangle', x: 0, y: 0, width: 160, height: 90,
            backgroundColor: '#ffb200', fillStyle: 'solid', strokeColor: '#222222',
            version: 1, versionNonce: 1,
          }],
          appState: {}, files: {},
        });
      },
      link: { viewOnly: true, edit() {}, onRemote() { return () => {}; } },
      saves: false,
      problems() { return () => {}; },
      async flush() {},
      close() {},
    };
    const heading = document.createElement('header');
    heading.className = 'drawer-head';
    heading.textContent = bead.title;
    const panel = new CanvasPanel(bead.id, room, async () => null, heading, {
      canvas: 'smoke-canvas', attached: true, kind: 'task', live,
    });
    document.querySelector('main.board .board-view').append(panel.el);
    await panel.start();
  }, { panelAsset, styleAsset, room, bead });
  await page.locator('.canvas-host .excalidraw').waitFor();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.canvas-host canvas')).some(canvas => {
    const drawing = canvas.getContext('2d');
    if (!drawing || !canvas.width || !canvas.height) return false;
    const colors = drawing.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < colors.length; i += 16) {
      if (colors[i] > 245 && colors[i + 1] >= 165 && colors[i + 1] <= 190 && colors[i + 2] < 15) return true;
    }
    return false;
  }));
  assert.equal(await page.locator('.canvas-note.error').count(), 0);
}

async function checkShell(browser, name, dir) {
for (const [width, height] of [[1280, 800], [390, 844]]) {
  const viewport = { width, height };
  const recordVideo = process.env.YOKE_RECORD_WEB_SHARED === '1' && width === 1280 ? { dir, size: viewport } : undefined;
  const context = await browser.newContext({ viewport, isMobile: width === 390, hasTouch: width === 390, recordVideo });
  const violations = [], errors = [];
  await context.exposeBinding('recordWebShellViolation', (_, value) => { violations.push(value); });
  await context.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', event => {
      void window.recordWebShellViolation({ directive: event.effectiveDirective, blocked: event.blockedURI, disposition: event.disposition });
    });
  });
  const network = await mockNetwork(context);
  const page = await context.newPage();
  collectErrors(page, errors);
  const shot = view => page.screenshot({ path: `${dir}/${width}x${height}-${view}.png` });
  try {
    await page.goto(origin);
    await page.getByRole('button', { name: /^Join project/ }).waitFor();
    await shot('welcome');
    await page.evaluate(() => sessionStorage.setItem('yoke.pkce', JSON.stringify({ state: 'smoke-state', verifier: 'v'.repeat(43) })));
    await page.goto(`${origin}/oauth/callback?code=smoke-code&state=smoke-state`);
    await page.waitForFunction(() => !new URL(location.href).searchParams.has('code'));
    await page.getByRole('button', { name: /^Join project/ }).waitFor();

    await page.goto(`${origin}/join/${room}#k=${key.toString('base64url')}&i=smoke-invite&r=viewer&relay=${relay}`);
    await page.waitForFunction(() => location.hash === '');
    await page.locator('main.chat').getByText('Welcome to the project, Sam.', { exact: true }).waitFor();
    await shot('chat');

    const banner = page.getByRole('link', { name: /download yoke for mac/i });
    await banner.focus();
    await banner.waitFor();
    await shot('banner');
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    await page.locator('main.board').getByText(bead.title, { exact: true }).waitFor();
    await shot('board');

    await openCanvas(page, `/assets/${panel[0]}`, styles ? `/assets/${styles}` : null);
    await shot('canvas');
    assert.deepEqual({ ...network.calls, sent: undefined }, { grants: ['authorization_code', 'refresh_token'], redeem: 1, socket: 1, sent: undefined });

    const sharedTab = await context.newPage();
    collectErrors(sharedTab, errors);
    const holdShot = async () => { if (recordVideo) await sharedTab.waitForTimeout(900); };
    const sharedLink = (kind, id, roomId = room, query = '') =>
      `${origin}/${query}#${new URLSearchParams({ room: roomId, kind, id })}`;
    await sharedTab.goto(sharedLink('message', 'smoke-message#0'));
    const signIn = sharedTab.getByRole('dialog', { name: 'Sign up or log in' });
    await signIn.waitFor();
    assert.equal(new URL(sharedTab.url()).hash, '');
    assert.equal(network.calls.socket, 1, 'the new tab must sign in before opening the saved room');
    await holdShot();
    await signIn.getByRole('button', { name: 'Log in' }).click();
    await sharedTab.locator('[data-msg="smoke-message#0"].shown').getByText('Welcome to the project, Sam.').waitFor();
    await holdShot();

    await sharedTab.goto(sharedLink('task', bead.id, room, '?shared=task'));
    await sharedTab.getByRole('complementary', { name: 'Task details' }).getByText(bead.title, { exact: true }).waitFor();
    await holdShot();

    await sharedTab.goto(sharedLink('epic', epic.id, room, '?shared=epic'));
    await sharedTab.getByRole('complementary', { name: 'Task details' }).getByText(epic.title, { exact: true }).waitFor();
    await holdShot();

    await sharedTab.goto(sharedLink('task', bead.id, 'b'.repeat(32), '?shared=unknown-room'));
    await sharedTab.getByText(/this browser no longer has the key to this project/i).waitFor();
    await sharedTab.getByRole('button', { name: /^Join project/ }).waitFor();
    assert.equal(await sharedTab.locator('main.board').count(), 0);
    assert.equal(network.calls.redeem, 1, 'shared destinations never redeem an invite');
    assert.equal(network.calls.socket, 4, 'the unowned room never opens a socket');
    await holdShot();
    const video = sharedTab.video();
    await sharedTab.close();
    if (video) {
      await video.saveAs(`${dir}/${width}x${height}-member-item-links.webm`);
      await video.delete();
    }

    const cancelTab = await context.newPage();
    collectErrors(cancelTab, errors);
    await cancelTab.addInitScript(() => {
      if (location.pathname === '/oauth/callback') {
        window.pendingItemAtCallback = sessionStorage.getItem('yoke.web.pendingSharedItem');
      }
    });
    await cancelTab.goto(sharedLink('task', bead.id));
    const cancelSignIn = cancelTab.getByRole('dialog', { name: 'Sign up or log in' });
    await cancelSignIn.getByRole('button', { name: 'Close' }).click();
    await cancelTab.getByRole('button', { name: 'Sign up or log in', exact: true }).click();
    await cancelSignIn.getByRole('button', { name: 'Log in' }).click();
    await cancelTab.locator('.app-bar').waitFor();
    assert.equal(await cancelTab.evaluate(() => window.pendingItemAtCallback), null, 'cancel drops the item from the next sign-in');
    await cancelTab.close();

    assert.deepEqual(errors, [], 'uncaught page errors');
    assert.deepEqual(network.unexpected, [], 'unexpected network requests');
    const reportOnly = violations.filter(item => item.disposition === 'report' && /trusted-types/.test(item.directive));
    assert.deepEqual(violations.filter(item => !reportOnly.includes(item)), [], 'enforced or unexpected CSP violations');
    console.log(`${name} ${width}×${height}: welcome, chat, board, canvas, Mac banner and member item links passed; 0 enforced CSP violations; ${reportOnly.length} report-only Trusted Types violations.`);
    if (reportOnly.length) console.log(JSON.stringify(reportOnly));
  } catch (error) {
    if (violations.length) console.error('CSP violations:', JSON.stringify(violations));
    if (errors.length) console.error('Page errors:', JSON.stringify(errors));
    throw error;
  } finally {
    await context.close();
  }
}
}

const out = await screenshotFolder(process.argv[2]);
const built = await readdir(resolve(dist, 'assets'));
const panel = built.filter(name => /^panel-.+\.js$/.test(name));
assert.equal(panel.length, 1, 'expected the built CanvasPanel entry');
const styles = built.find(name => /^panel-.+\.css$/.test(name));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  const root = await fetch(origin, { method: 'HEAD' });
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('referrer-policy'), 'no-referrer');
  const policy = root.headers.get('content-security-policy')?.split(';').map(rule => rule.trim()) ?? [];
  const connect = policy.find(rule => rule.startsWith('connect-src ')) ?? '';
  assert.ok(connect.includes(relay) && connect.includes(issuer) && !connect.includes('staging'));
  assert.ok(policy.includes("script-src 'self'"));

  // One engine's failure still lets the other run, so a break in only one says which.
  const failed = [];
  for (const [name, type] of Object.entries({ chromium, webkit })) {
    const dir = `${out}/${name}`;
    await mkdir(dir, { recursive: true });
    const browser = await type.launch({ headless: true });
    try {
      await checkShell(browser, name, dir);
      await checkMissingTask(browser, name);
      for (const [width, height] of [[1280, 800], [390, 844]]) await checkMentionMenu(browser, name, dir, { width, height });
      for (const [width, height] of [[1280, 800], [390, 844]]) await checkChannels(browser, name, dir, { width, height });
    } catch (error) {
      failed.push(`${name}: ${error.stack}`);
    } finally {
      await browser.close();
    }
  }
  if (failed.length) { console.error(failed.join('\n')); process.exitCode = 1; }
} finally {
  server.close();
}
