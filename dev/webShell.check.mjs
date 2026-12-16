// npm run build:web && node dev/webShell.check.mjs [evidence/web/chunk6]
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';

const dist = resolve('dist-web');
const out = process.argv[2] ?? 'evidence/web/chunk6';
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
function hostFrame(type, seq, value) {
  const id = `e${seq}`;
  const nonce = Buffer.alloc(24, seq);
  const aad = Buffer.from(`yoke-room-v2\0host\0${type}\0${room}\0${id}`);
  const encrypted = xchacha20poly1305(key, nonce, aad).encrypt(Buffer.from(JSON.stringify(value)));
  return { type, seq, from: 'smoke-host', body: `${id}.v2.${Buffer.concat([nonce, encrypted]).toString('base64url')}` };
}

async function mockNetwork(context) {
  const unexpected = [];
  const calls = { grants: [], redeem: 0, socket: 0 };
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
    if (url.origin === relay && url.pathname === '/api/health') return route.fulfill({ headers: cors, json: { protocol: 2 } });
    if (url.origin === relay && url.pathname === `/api/rooms/${room}/redeem` && request.method() === 'POST') {
      calls.redeem++;
      return route.fulfill({ headers: cors, json: { member, name: person.name, role: 'viewer', admitted: true } });
    }
    unexpected.push(`${url.origin}${url.pathname}`);
    return route.abort();
  });
  await context.routeWebSocket(`${relay.replace(/^http/, 'ws')}/api/rooms/${room}/ws`, (socket) => {
    socket.onMessage((message) => {
      if (JSON.parse(String(message)).type !== 'auth') return;
      calls.socket++;
      const hello = { type: 'hello', member, host: 'smoke-host', admitted: true, access: 'viewer' };
      const event = { type: 'posted', id: 'smoke-message', at: Date.now(), file: 'welcome.md', text: 'Welcome to the project, Sam.' };
      for (const frame of [hello, hostFrame('event', 1, event), hostFrame('beads', 2, { beads: [bead] })]) {
        socket.send(JSON.stringify(frame));
      }
    });
  });
  return { unexpected, calls };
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

await mkdir(out, { recursive: true });
const built = await readdir(resolve(dist, 'assets'));
const panel = built.filter(name => /^panel-.+\.js$/.test(name));
assert.equal(panel.length, 1, 'expected the built CanvasPanel entry');
const styles = built.find(name => /^panel-.+\.css$/.test(name));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  const root = await fetch(origin, { method: 'HEAD' });
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('referrer-policy'), 'no-referrer');
  const policy = root.headers.get('content-security-policy')?.split(';').map(rule => rule.trim()) ?? [];
  const connect = policy.find(rule => rule.startsWith('connect-src ')) ?? '';
  assert.ok(connect.includes(relay) && connect.includes(issuer) && !connect.includes('staging'));
  assert.ok(policy.includes("script-src 'self'"));

  browser = await chromium.launch({ headless: true });
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: width === 390, hasTouch: width === 390 });
    const violations = [], errors = [];
    await context.exposeBinding('recordWebShellViolation', (_, value) => { violations.push(value); });
    await context.addInitScript(() => {
      window.addEventListener('securitypolicyviolation', event => {
        void window.recordWebShellViolation({ directive: event.effectiveDirective, blocked: event.blockedURI, disposition: event.disposition });
      });
    });
    const network = await mockNetwork(context);
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const shot = view => page.screenshot({ path: `${out}/${width}x${height}-${view}.png` });
    try {
      await page.goto(origin);
      await page.getByLabel(/invite link/i).waitFor();
      await shot('welcome');
      await page.evaluate(() => sessionStorage.setItem('yoke.pkce', JSON.stringify({ state: 'smoke-state', verifier: 'v'.repeat(43) })));
      await page.goto(`${origin}/oauth/callback?code=smoke-code&state=smoke-state`);
      await page.waitForFunction(() => !new URL(location.href).searchParams.has('code'));
      await page.getByLabel(/invite link/i).waitFor();

      await page.goto(`${origin}/join/${room}#k=${key.toString('base64url')}&i=smoke-invite&r=viewer&relay=${relay}`);
      await page.waitForFunction(() => location.hash === '');
      await page.getByRole('button', { name: /^Join(?: project)?$/i }).click();
      await page.locator('main.chat').getByText('Welcome to the project, Sam.', { exact: true }).waitFor();
      await shot('chat');

      const banner = page.getByRole('link', { name: /download yoke for mac/i });
      await banner.focus();
      await banner.waitFor();
      await shot('banner');
      await page.getByRole('button', { name: /^Board(?:,|$)/ }).first().click();
      await page.locator('main.board').getByText(bead.title, { exact: true }).waitFor();
      await shot('board');

      await openCanvas(page, `/assets/${panel[0]}`, styles ? `/assets/${styles}` : null);
      await shot('canvas');
      assert.deepEqual(errors, [], 'uncaught page errors');
      assert.deepEqual(network.unexpected, [], 'unexpected network requests');
      assert.deepEqual(network.calls, { grants: ['authorization_code', 'refresh_token'], redeem: 1, socket: 1 });
      const reportOnly = violations.filter(item => item.disposition === 'report' && /trusted-types/.test(item.directive));
      assert.deepEqual(violations.filter(item => !reportOnly.includes(item)), [], 'enforced or unexpected CSP violations');
      console.log(`${width}×${height}: welcome, chat, board, canvas and Mac banner passed; 0 enforced CSP violations; ${reportOnly.length} report-only Trusted Types violations.`);
      if (reportOnly.length) console.log(JSON.stringify(reportOnly));
    } catch (error) {
      if (violations.length) console.error('CSP violations:', JSON.stringify(violations));
      if (errors.length) console.error('Page errors:', JSON.stringify(errors));
      throw error;
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  server.close();
}
