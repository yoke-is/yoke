// npm run build:web && node dev/webOwnerName.check.mjs [evidence/web/owner-name]
// Someone joins from the browser a project whose agents aren't running, so its owner's Yoke sends no
// agents and no name with them. The window still calls the owner by the name the server lists the
// project under, and by the plain words when there is none. Chromium and WebKit.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { noNetwork, webBuild } from './webBuild.mjs';

const dist = webBuild();
const out = process.argv[2] ?? 'evidence/web/owner-name';
const { relay, issuer } = WEB_ORIGINS.production;
const app = 'https://app.yoke.is', host = 'owner-name-host', member = 'owner-name-member', room = 'c'.repeat(32);
const key = Buffer.alloc(32, 3), person = { sub: 'owner-name-person', name: 'Sam Rivera' };
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };
const env = {
  RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'owner-name-client',
  ASSETS: { async fetch(request) {
    const file = resolve(dist, `.${decodeURIComponent(new URL(request.url).pathname)}`);
    if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
    try { return new Response(await readFile(file), { headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' } }); }
    catch { return new Response('Not found', { status: 404 }); }
  } },
};

async function run(engine, name, listed, notice) {
  const browser = await engine.launch({ headless: true, proxy: await noNetwork() });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const cors = { 'access-control-allow-origin': app, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
    const errors = [];
    let projects = [];
    await context.route('**/*', async (route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === app) {
        const answer = await worker.fetch(new Request(url, { method: request.method() }), env);
        return route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
      }
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      if (url.origin === issuer && url.pathname === '/oauth/token') {
        const claims = Buffer.from(JSON.stringify({ sub: person.sub })).toString('base64url');
        return route.fulfill({ headers: cors, json: { access_token: `owner.${claims}.name`, refresh_token: 'owner-name-refresh', expires_in: 3600 } });
      }
      if (url.origin === issuer && url.pathname === '/oauth/userinfo') return route.fulfill({ headers: cors, json: person });
      if (url.origin === relay && url.pathname === '/api/projects') return route.fulfill({ headers: cors, json: { projects, invites: [] } });
      // Their own profile, read for the colour they chose.
      if (url.origin === relay && url.pathname === '/api/account' && request.method() === 'GET') return route.fulfill({ headers: cors, json: { name: person.name, photo: null, ring: null } });
      if (url.origin === relay && url.pathname === '/api/health') return route.fulfill({ headers: cors, json: { protocol: 2 } });
      if (url.origin === relay && url.pathname === `/api/rooms/${room}/redeem`) {
        projects = [{ project: room, name: 'Lantern', role: 'owner', admitted: true, host: listed, onServer: false }];
        return route.fulfill({ headers: cors, json: { member, name: person.name, role: 'owner', admitted: true } });
      }
      return route.abort();
    });
    await context.routeWebSocket(`${relay.replace(/^http/, 'ws')}/api/rooms/${room}/ws`, (socket) => socket.onMessage((message) => {
      if (JSON.parse(String(message)).type === 'auth') socket.send(JSON.stringify({ type: 'hello', member, host, admitted: true, access: 'owner', dm: true }));
    }));
    const page = await context.newPage();
    page.on('pageerror', (e) => { if (!e.message.startsWith('ResizeObserver loop')) errors.push(e.message); });
    await page.goto(app);
    await page.getByRole('button', { name: /^Join project/ }).waitFor();
    await page.evaluate(() => sessionStorage.setItem('yoke.pkce', JSON.stringify({ state: 'owner-name', verifier: 'v'.repeat(43) })));
    await page.goto(`${app}/oauth/callback?code=code&state=owner-name`);
    await page.locator('.app-bar').waitFor();
    await page.goto(`${app}/join/${room}#k=${key.toString('base64url')}&i=owner-name&r=owner&relay=${relay}`);
    await page.getByRole('button', { name: /^Join(?: project)?$/i }).click();
    const read = async (when) => {
      await page.getByText(notice).waitFor({ timeout: 15_000 }).catch(async () => assert.fail(`${name}, ${when}: no "${notice}" in "${await page.locator('body').innerText()}"`));
    };
    await read('just joined');
    await page.screenshot({ path: `${out}/${name}-${listed ? 'named' : 'unnamed'}.png` });
    if (listed) assert.doesNotMatch(await page.locator('body').innerText(), /[Tt]he (?:project owner|owner|host)\b/, `${name}: the window still says "the owner"`);
    await page.reload();
    // A reload can open on the start page, with the project in the sidebar.
    await page.getByRole('button', { name: /Shared project/ }).first().click();
    await read('after a reload');
    assert.deepEqual(errors, []);
    console.log(`${name}: ${notice}`);
  } finally { await browser.close(); }
}

await mkdir(out, { recursive: true });
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  await run(engine, name, 'Marlow', 'Marlow is offline.');
  await run(engine, name, '', 'Owner offline.');
}
