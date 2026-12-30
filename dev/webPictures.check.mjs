// npm run build:web && node dev/webPictures.check.mjs [OUT_DIR]
// An invited person's browser holds a chat of 64 pictures. The window draws only the pictures near the
// view, a refresh brings no others, and the rest come as the person scrolls to them, at their own size
// so nothing jumps. A picture still opens large and copies whole. Chromium and WebKit.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { chromium, webkit } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { collectErrors, noNetwork, webBuild } from './webBuild.mjs';

const dist = webBuild(), proxy = await noNetwork();
const out = process.argv[2] ?? 'evidence/web/pictures';
const { relay, issuer } = WEB_ORIGINS.production;
const app = 'https://app.yoke.is', host = 'pictures-host', member = 'pictures-member', room = 'd'.repeat(32), COUNT = 64;
const key = Buffer.alloc(32, 5), person = { sub: 'pictures-person', name: 'Sam Rivera' };
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };
const env = {
  RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'pictures-client',
  ASSETS: { async fetch(request) {
    const file = resolve(dist, `.${decodeURIComponent(new URL(request.url).pathname)}`);
    if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
    try { return new Response(await readFile(file), { headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' } }); }
    catch { return new Response('Not found', { status: 404 }); }
  } },
};

/** A frame from the host, sealed as src/web/seal.ts does. */
function frame(type, id, seq, value) {
  const nonce = randomBytes(24);
  const sealed = xchacha20poly1305(key, nonce, Buffer.from(`yoke-room-v2\0host\0${type}\0${room}\0${id}`)).encrypt(Buffer.from(JSON.stringify(value)));
  return JSON.stringify({ type, seq, from: host, body: `${id}.v2.${Buffer.concat([nonce, sealed]).toString('base64url')}` });
}
/** `COUNT` pictures of 640 by 360, near the 130,000 characters sharing shrinks one to. */
const draw = (count) => Array.from({ length: count }, (_, n) => {
  const c = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), g = c.getContext('2d');
  const noise = g.createImageData(640, 90);
  for (let i = 0; i < noise.data.length; i++) noise.data[i] = i % 4 === 3 ? 255 : Math.random() * 256;
  g.fillStyle = `hsl(${n * 5} 60% 60%)`; g.fillRect(0, 0, 640, 360); g.putImageData(noise, 0, 270);
  g.fillStyle = '#fff'; g.font = '80px system-ui'; g.fillText(`Shot ${n}`, 40, 150);
  return c.toDataURL('image/jpeg', 0.95);
});
/** Each picture in the chat: how far outside the view it is, its height, and the characters of picture data it holds. */
const look = () => {
  const view = document.querySelector('.thread').getBoundingClientRect();
  return [...document.querySelectorAll('.thread .message-image')].map((b) => {
    const r = b.getBoundingClientRect(), src = b.querySelector('img').src;
    return { name: b.getAttribute('aria-label'), away: Math.round(Math.max(view.top - r.bottom, r.top - view.bottom)), tall: Math.round(r.height), held: src.startsWith('data:image/jpeg') ? src.length : 0 };
  });
};

async function run(engine, name) {
  const browser = await engine.launch({ headless: true, proxy });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const blank = await context.newPage(), pictures = await blank.evaluate(draw, COUNT);
    await blank.close();
    const total = pictures.reduce((n, p) => n + p.length, 0);
    const cors = { 'access-control-allow-origin': app, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
    const errors = [];
    let projects = [], send;
    await context.route('**/*', async (route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === app) {
        const answer = await worker.fetch(new Request(url, { method: request.method() }), env);
        return route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
      }
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      if (url.origin === issuer && url.pathname === '/oauth/token') {
        const claims = Buffer.from(JSON.stringify({ sub: person.sub })).toString('base64url');
        return route.fulfill({ headers: cors, json: { access_token: `pictures.${claims}.name`, refresh_token: 'pictures-refresh', expires_in: 3600 } });
      }
      if (url.origin === issuer && url.pathname === '/oauth/userinfo') return route.fulfill({ headers: cors, json: person });
      if (url.origin === relay && url.pathname === '/api/projects') return route.fulfill({ headers: cors, json: { projects, invites: [] } });
      // Their own profile, read for the colour they chose.
      if (url.origin === relay && url.pathname === '/api/account' && request.method() === 'GET') return route.fulfill({ headers: cors, json: { name: person.name, photo: null, ring: null } });
      if (url.origin === relay && url.pathname === '/api/health') return route.fulfill({ headers: cors, json: { protocol: 2 } });
      if (url.origin === relay && url.pathname === `/api/rooms/${room}/redeem`) {
        projects = [{ project: room, name: 'Lantern', role: 'collaborator', admitted: true, host: 'Dana', onServer: false }];
        return route.fulfill({ headers: cors, json: { member, name: person.name, role: 'collaborator', admitted: true } });
      }
      return route.abort();
    });
    const event = (n, text) => frame('event', `e${n}`, n + 1,
      { type: 'sent', id: `s${n}`, at: Date.now() - 1e6 + n * 1000, text, to: room, label: 'Concierge', author: { id: 'host', name: 'Dana', role: 'host' } });
    await context.routeWebSocket(`${relay.replace(/^http/, 'ws')}/api/rooms/${room}/ws`, (socket) => socket.onMessage((message) => {
      if (JSON.parse(String(message)).type !== 'auth') return;
      send = (data) => socket.send(data);
      send(JSON.stringify({ type: 'hello', member, host, admitted: true, access: 'collaborator', dm: true }));
      pictures.forEach((p, n) => send(event(n, `Look at shot ${n}\n![shot ${n}](${p})`)));
    }));
    const page = await context.newPage();
    collectErrors(page, errors);
    await page.goto(app);
    await page.getByRole('button', { name: /^Join project/ }).waitFor();
    await page.evaluate(() => sessionStorage.setItem('yoke.pkce', JSON.stringify({ state: 'pictures', verifier: 'v'.repeat(43) })));
    await page.goto(`${app}/oauth/callback?code=code&state=pictures`);
    await page.locator('.app-bar').waitFor();
    await page.goto(`${app}/join/${room}#k=${key.toString('base64url')}&i=pictures&r=collaborator&relay=${relay}`);
    await page.getByRole('button', { name: /^Join(?: project)?$/i }).click();
    await page.getByText(`Look at shot ${COUNT - 1}`).first().waitFor({ timeout: 30_000 });
    // Opened again, as on any other day: while the chat was still coming in, each picture passed the view.
    await page.reload();
    await page.getByRole('button', { name: /Shared project|Lantern/ }).first().click();
    const last = page.locator('.thread').getByRole('button', { name: `Enlarge shot ${COUNT - 1}`, exact: true });
    await last.waitFor();
    await page.waitForFunction((n) => document.querySelector(`.thread [aria-label="Enlarge shot ${n}"] img`)?.src.startsWith('data:image/jpeg'), COUNT - 1);
    const check = async (when) => {
      const all = await page.evaluate(look), held = all.filter((p) => p.held), far = all.filter((p) => p.away >= 640 && p.held);
      const chars = held.reduce((n, p) => n + p.held, 0);
      console.log(`${name}, ${when}: ${held.length} of ${all.length} drawn pictures hold their data, ${(chars / 1e6).toFixed(2)} of the chat's ${(total / 1e6).toFixed(2)} MB`);
      return { all, held, far, chars };
    };
    const opened = await check('opened');
    await page.screenshot({ path: `${out}/${name}-opened.png` });
    assert.deepEqual(opened.far.map((p) => p.name), [], 'no picture far from the view was fetched');
    assert.ok(total > 5e6 && opened.chars < total / 4, 'most of the chat stayed out of the window');
    // Another message comes, which reads the whole thread again.
    send(event(COUNT, 'And that is all of them'));
    await page.getByText('And that is all of them').first().waitFor();
    assert.ok((await check('after a refresh')).chars <= opened.chars, 'a refresh brings no more pictures');
    // Scrolled to: the pictures come, in boxes that were already their size.
    const before = new Map((await page.evaluate(look)).map((p) => [p.name, p.tall]));
    await page.locator('.thread').evaluate((t) => { t.scrollTop -= 5000; });
    // Asked again and again from here: the web app's own rules refuse a script made from text.
    const showing = async () => (await page.evaluate(look)).filter((p) => p.away < 0);
    for (let tries = 0, now = await showing(); !now.length || now.some((p) => !p.held); now = await showing()) {
      assert.ok(++tries < 100, `still waiting for ${now.filter((p) => !p.held).map((p) => p.name)}`);
      await page.waitForTimeout(100);
    }
    const scrolled = await check('scrolled up');
    for (const p of scrolled.held) if (before.has(p.name)) assert.equal(p.tall, before.get(p.name), `${p.name} kept its size`);
    await page.screenshot({ path: `${out}/${name}-scrolled.png` });
    // Enlarged, it is the picture itself.
    const seen = scrolled.all.find((p) => p.away < -100), n = Number(/\d+$/.exec(seen.name)[0]);
    await page.locator('.thread').getByRole('button', { name: seen.name, exact: true }).click();
    await page.waitForFunction((src) => [...document.querySelectorAll('img')].some((i) => !i.closest('.thread') && i.src === src && i.naturalWidth === 640), pictures[n]);
    await page.screenshot({ path: `${out}/${name}-enlarged.png` });
    await page.keyboard.press('Escape');
    // Copied, the message carries the picture and not its reference.
    const copied = await page.evaluate(async (label) => {
      let text;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { text = t; }, write: async ([item]) => { text = await (await item.getType('text/plain')).text(); } } });
      const message = [...document.querySelectorAll('.thread .message-image')].find((b) => b.getAttribute('aria-label') === label).closest('[data-msg]');
      message.querySelector('button[aria-label^="Copy"]').click();
      for (let i = 0; i < 50 && text === undefined; i++) await new Promise((r) => setTimeout(r, 100));
      return text;
    }, seen.name);
    assert.ok(copied?.includes(pictures[n]) && !copied.includes('yoke-image:'), `copied: ${String(copied).slice(0, 200)}`);
    assert.deepEqual(errors.filter((e) => !e.startsWith('ResizeObserver loop')), []);
  } finally { await browser.close(); }
}

await mkdir(out, { recursive: true });
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) await run(engine, name);
console.log('web pictures check passed');
