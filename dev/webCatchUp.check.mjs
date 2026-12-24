// npm run build:web && node dev/webCatchUp.check.mjs [evidence/web/catch-up]
// Someone let in to a busy project from the browser: the relay sends its whole kept backlog, oldest
// first, with the channel list and the agents after the messages. All of it has to be on
// screen soon, not once every message has been saved and drawn by itself. Then a message in a channel
// they aren't looking at makes that channel stand out until they open it. Chromium and WebKit.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { noNetwork, webBuild } from './webBuild.mjs';

const dist = webBuild(), proxy = await noNetwork();
const out = process.argv[2] ?? 'evidence/web/catch-up';
/** What the relay keeps of a room's messages (BACKLOG_MAX in relay/src/room.ts), less the few other frames. */
const MESSAGES = Number(process.env.MESSAGES ?? 480);
/** Saving and drawing each frame by itself takes far longer than this for so many. */
const LIMIT_MS = Number(process.env.LIMIT_MS ?? 6_000);
const { relay, issuer } = WEB_ORIGINS.production;
const app = 'https://app.yoke.is', host = 'catch-up-host', member = 'catch-up-member', room = 'c'.repeat(32);
const key = Buffer.alloc(32, 3), person = { sub: 'catch-up-person', name: 'Sam Rivera' };
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };
const env = {
  RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'catch-up-client',
  ASSETS: { async fetch(request) {
    const file = resolve(dist, `.${decodeURIComponent(new URL(request.url).pathname)}`);
    if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
    try { return new Response(await readFile(file), { headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' } }); }
    catch { return new Response('Not found', { status: 404 }); }
  } },
};

let seq = 0;
function frame(type, id, value) {
  const nonce = randomBytes(24);
  const sealed = xchacha20poly1305(key, nonce, Buffer.from(`yoke-room-v2\0host\0${type}\0${room}\0${id}`)).encrypt(Buffer.from(JSON.stringify(value)));
  return JSON.stringify({ type, seq: ++seq, from: host, body: `${id}.v2.${Buffer.concat([nonce, sealed]).toString('base64url')}` });
}
const start = Date.now() - MESSAGES * 60_000;
const words = (n) => `Update ${n}. @robin finished the import and the checks pass.\n\n- **Board:** three tasks moved to Done\n- **Next:** the empty state, then its test\n\n${'The rest of the note says what changed, why, and what to look at first. '.repeat(1 + (n % 9))}`;
/** A busy project's board. The relay keeps only the newest, which can be older than most messages. */
const board = Array.from({ length: 300 }, (_, n) => ({ id: `task-${n}`, title: `Task ${n}: tidy the import and its test`, description: 'What to change and how to tell it is done. '.repeat(6), status: n % 3 ? 'open' : 'in_progress', issue_type: 'task', priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }));
const backlog = [
  frame('beads', 'b1', { beads: board }),
  ...Array.from({ length: MESSAGES }, (_, n) => frame('event', `e${n}`, { type: 'posted', id: `m${n}`, at: start + n * 60_000, file: `m${n}.md`, text: n === MESSAGES - 1 ? 'The newest message of all.' : words(n) })),
  frame('dm', 'dk-1', { kind: 'channels', from: host, to: member, keys: {}, shared: { channels: [{ id: 'c-design', name: 'Design', at: 1 }], names: {}, placed: {} } }),
  frame('agents', 'a1', { kitchen_id: 'catch-up', agents: [{ name: 'robin', role: 'cook', state: 'idle', active: null }] }),
];

async function run(engine, name) {
  const browser = await engine.launch({ headless: true, proxy });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const cors = { 'access-control-allow-origin': app, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
    const unexpected = [], errors = [];
    await context.route('**/*', async (route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === app) {
        const answer = await worker.fetch(new Request(url, { method: request.method() }), env);
        return route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
      }
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      if (url.origin === issuer && url.pathname === '/oauth/token') {
        const claims = Buffer.from(JSON.stringify({ sub: person.sub })).toString('base64url');
        return route.fulfill({ headers: cors, json: { access_token: `catch.${claims}.up`, refresh_token: 'catch-up-refresh', expires_in: 3600 } });
      }
      if (url.origin === issuer && url.pathname === '/oauth/userinfo') return route.fulfill({ headers: cors, json: person });
      if (url.origin === relay && url.pathname === '/api/projects') return route.fulfill({ headers: cors, json: { projects: [], invites: [] } });
      if (url.origin === relay && url.pathname === '/api/health') return route.fulfill({ headers: cors, json: { protocol: 2 } });
      if (url.origin === relay && url.pathname === `/api/rooms/${room}/redeem`) return route.fulfill({ headers: cors, json: { member, name: person.name, role: 'viewer', admitted: true } });
      unexpected.push(`${url.origin}${url.pathname}`);
      return route.abort();
    });
    let sentAt = 0, live;
    await context.routeWebSocket(`${relay.replace(/^http/, 'ws')}/api/rooms/${room}/ws`, (socket) => socket.onMessage((message) => {
      const said = JSON.parse(String(message));
      if (said.type !== 'auth') return;
      sentAt = Date.now();
      live = socket;
      socket.send(JSON.stringify({ type: 'hello', member, host, admitted: true, access: 'viewer', dm: true }));
      for (const f of backlog) if (JSON.parse(f).seq > said.since) socket.send(f);
    }));
    const page = await context.newPage();
    // The browser's notice that a resize is measured in the next frame instead; WebKit gives it now and then.
    page.on('pageerror', (e) => { if (!e.message.startsWith('ResizeObserver loop')) errors.push(e.message); });
    await page.goto(app);
    await page.getByRole('button', { name: /^Join project/ }).waitFor();
    await page.evaluate(() => sessionStorage.setItem('yoke.pkce', JSON.stringify({ state: 'catch-up', verifier: 'v'.repeat(43) })));
    await page.goto(`${app}/oauth/callback?code=code&state=catch-up`);
    await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
    await page.goto(`${app}/join/${room}#k=${key.toString('base64url')}&i=catch-up&r=viewer&relay=${relay}`);
    await page.getByRole('button', { name: /^Join(?: project)?$/i }).click();
    const took = {};
    const shows = async (what, locator) => {
      await locator.waitFor({ timeout: Number(process.env.WAIT_MS ?? 60_000) });
      took[what] = Date.now() - sentAt;
    };
    await page.locator('main.chat').waitFor();
    await Promise.all([
      shows('newest message', page.locator('main.chat').getByText('The newest message of all.', { exact: true })),
      shows('channels', page.locator('[data-channel="c-design"]')),
      shows('agents', page.locator('aside.panel').getByRole('button', { name: /^Details for robin/i }).first()),
    ]);
    await page.screenshot({ path: `${out}/${name}.png` });
    console.log(`${name}: ${MESSAGES} messages; ${Object.entries(took).map(([what, ms]) => `${what} after ${ms} ms`).join(', ')}`);
    const design = page.locator('[data-channel="c-design"]'), count = design.locator('.channel-unread');
    assert.equal(await count.count(), 0, `${name}: nothing was said in Design yet`);
    live.send(frame('event', 'e9000', { type: 'sent', id: 'in-design', at: Date.now(), text: 'The first drawing is up.', to: 'catch-up', label: 'robin', author: { name: 'Dana', role: 'host' }, channel: 'c-design' }));
    await page.locator('[data-channel="c-design"].unread').waitFor({ timeout: 10_000 });
    assert.equal(await count.textContent(), '1');
    await page.screenshot({ path: `${out}/${name}-unread.png` });
    await design.click();
    await page.locator('main.chat').getByText('The first drawing is up.', { exact: true }).waitFor();
    await count.waitFor({ state: 'detached', timeout: 10_000 });
    assert.deepEqual({ unexpected, errors }, { unexpected: [], errors: [] });
    for (const [what, ms] of Object.entries(took)) assert.ok(ms <= LIMIT_MS, `${name}: ${what} took ${ms} ms, over ${LIMIT_MS}`);
  } finally { await browser.close(); }
}

await mkdir(out, { recursive: true });
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) await run(engine, name);
