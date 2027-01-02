// npm run build:web && node dev/webPhone.check.mjs [OUT_DIR]
// Yoke on an iPhone's home screen, at 390x844: the manifest and icon the page names, then an app that
// starts with a storage of its own. Signed in on yoke.is, it signs in by itself, says how to open a
// project joined in another browser, and there someone reads the chat, writes, and sees the agents and
// the Board, as an Owner, a Collaborator and a Viewer. Opened again, it signs in by itself and lists the project.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { chromium, webkit } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { collectErrors, noNetwork, webBuild } from './webBuild.mjs';
import { screenshotFolder } from './screenshotFolder.mjs';

const dist = webBuild(), proxy = await noNetwork();
const out = await screenshotFolder(process.argv[2]);
const { relay, issuer } = WEB_ORIGINS.production;
const app = 'https://app.yoke.is', host = 'phone-host', member = 'phone-member', room = 'e'.repeat(32), key = Buffer.alloc(32, 7);
const person = { sub: 'phone-person', name: 'Sam Rivera' };
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const env = {
  RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'phone-client',
  ASSETS: { async fetch(request) {
    const file = resolve(dist, `.${decodeURIComponent(new URL(request.url).pathname)}`);
    if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
    try { return new Response(await readFile(file), { headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' } }); }
    catch { return new Response('Not found', { status: 404 }); }
  } },
};
const aad = (from, type, id) => Buffer.from(`yoke-room-v2\0${from}\0${type}\0${room}\0${id}`);
function frame(type, id, seq, value) {
  const nonce = randomBytes(24);
  const sealed = xchacha20poly1305(key, nonce, aad('host', type, id)).encrypt(Buffer.from(JSON.stringify(value)));
  return JSON.stringify({ type, seq, from: host, body: `${id}.v2.${Buffer.concat([nonce, sealed]).toString('base64url')}` });
}
function opened({ type, body }) {
  const [id, , sealed] = body.split('.'), raw = Buffer.from(sealed, 'base64url');
  return Buffer.from(xchacha20poly1305(key, raw.subarray(0, 24), aad('guest', type, id)).decrypt(raw.subarray(24))).toString();
}
const bead = (id, title, more = {}) => ({ id, title, description: '', status: 'open', issue_type: 'task', priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...more });
const said = (n, text) => frame('event', `e${n}`, n, { type: 'sent', id: `s${n}`, at: Date.now() - 1e6 + n * 1000, text, to: 'AD', label: 'Concierge', author: { id: host, name: 'Dana', role: 'host' } });

/** The page's manifest as the browser itself reads it, under the page's own rules. */
async function manifest() {
  const browser = await chromium.launch({ proxy });
  try {
    const page = await phone(browser, 'light', 'viewer');
    await page.goto(app);
    const cdp = await page.context().newCDPSession(page);
    const { data, errors } = await cdp.send('Page.getAppManifest');
    assert.deepEqual(errors, []);
    assert.ok(data, 'the page has a manifest its own rules let the browser read');
    const read = JSON.parse(data);
    console.log('manifest:', JSON.stringify(read));
    assert.deepEqual([read.name, read.start_url, read.scope, read.display], ['Yoke', '/', '/', 'standalone']);
    assert.deepEqual((await cdp.send('Page.getInstallabilityErrors')).installabilityErrors, [], 'the browser would install it');
    const icons = [...read.icons, { src: await page.locator('link[rel=apple-touch-icon]').getAttribute('href'), sizes: '180x180' }];
    for (const { src, sizes } of icons) {
      const size = await page.evaluate(async (src) => { const i = new Image(); i.src = src; await i.decode(); return `${i.naturalWidth}x${i.naturalHeight}`; }, src);
      assert.equal(size, sizes, src);
    }
    // Under the clock and above the home bar: the page keeps clear of both.
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } });
    const box = await page.locator('#app').evaluate((el) => [el.getBoundingClientRect().bottom, document.body.firstElementChild.getBoundingClientRect().top]);
    assert.ok(box[0] <= 844 - 34 && box[1] >= 59, `the page keeps clear of the clock and the home bar: ${box}`);
  } finally { await browser.close(); }
}

/** An iPhone's window with nothing stored but yoke.is's own sign-in, and the project it lists. */
async function phone(browser, colorScheme, role) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme });
  await context.addCookies([{ name: '__client_uat', value: '1797500000', domain: '.yoke.is', path: '/', secure: true, sameSite: 'Lax' }]);
  const cors = { 'access-control-allow-origin': app, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  const go = (url) => ({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(url)})</script>` });
  context.sent = [];
  await context.route('**/*', async (route) => {
    const request = route.request(), url = new URL(request.url()), at = url.origin + url.pathname;
    if (url.origin === app) {
      const answer = await worker.fetch(new Request(url, { method: request.method() }), env);
      return route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (at === `${relay}/sign-in`) return route.fulfill(go(url.searchParams.get('resume')));
    if (at === `${issuer}/oauth/authorize`) return route.fulfill(go(`${url.searchParams.get('redirect_uri')}?code=code&state=${url.searchParams.get('state')}`));
    if (at === `${issuer}/oauth/token`) return route.fulfill({ headers: cors, json: { access_token: `a.${Buffer.from(JSON.stringify({ sub: person.sub })).toString('base64url')}.b`, refresh_token: 'phone-refresh', expires_in: 3600 } });
    if (at === `${issuer}/oauth/userinfo`) return route.fulfill({ headers: cors, json: person });
    if (at === `${relay}/api/projects`) return route.fulfill({ headers: cors, json: { projects: [{ project: room, name: 'Lantern', role, admitted: true, host: 'Dana', onServer: false }], invites: [] } });
    if (at === `${relay}/api/health`) return route.fulfill({ headers: cors, json: { protocol: 2 } });
    if (at === `${relay}/api/rooms/${room}/redeem`) return route.fulfill({ headers: cors, json: { member, name: person.name, role, admitted: true } });
    return route.abort();
  });
  await context.routeWebSocket(`${relay.replace(/^http/, 'ws')}/api/rooms/${room}/ws`, (socket) => socket.onMessage((message) => {
    const got = JSON.parse(String(message));
    if (got.type === 'send') {
      const { text } = JSON.parse(opened(got)), id = got.body.split('.')[0];
      context.sent.push(text);
      socket.send(frame('event', 'e7', 7, { type: 'sent', id: 's7', at: Date.now(), text, to: 'AD', label: 'Concierge', author: { id: member, name: person.name, role: 'guest' } }));
      socket.send(frame('ack', id, 8, { id, ack: { status: 'sent', message: 's7' } }));
    }
    if (got.type !== 'auth') return;
    socket.send(JSON.stringify({ type: 'hello', member, host, admitted: true, access: role, dm: true }));
    for (const f of [
      ...['The launch page is ready to read.', 'Eng is on the sign-up form next.', 'Could you look at the welcome words today?'].map((text, n) => said(n + 1, text)),
      frame('beads', 'e4', 4, { beads: [bead('lan-1', 'Write the welcome words'), bead('lan-2', 'Check the sign-up form', { status: 'in_progress', assignee: 'eng' })] }),
      frame('agents', 'e5', 5, { chief: 'AD', host: { name: 'Dana' }, agents: [{ name: 'AD', role: 'sous', state: 'idle' }, { name: 'eng', role: 'eng', state: 'busy' }] }),
      frame('dm', 'dk-6', 6, { kind: 'channels', from: host, to: member, keys: {}, shared: { channels: [], names: { [member]: person.name } } }),
    ]) socket.send(f);
  }));
  return context.newPage();
}

async function use(browser, theme, role) {
  const page = await phone(browser, theme, role), errors = [];
  page.setDefaultTimeout(15_000);
  collectErrors(page, errors);
  const shot = async (view) => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, `${role}: ${view} scrolls sideways`);
    await page.screenshot({ path: `${out}/${role}-${theme}-${view}.png` });
  };
  await page.goto(app);
  await page.getByText("This project is still on Dana's Mac.").waitFor();
  await shot('1-other-browser');
  await page.getByRole('button', { name: 'Open with an invite link' }).tap();
  await page.getByLabel('Invite link').fill(`${app}/join/${room}#k=${key.toString('base64url')}&i=phone&r=${role}&relay=${relay}`);
  await page.getByRole('button', { name: /^Join(?: project)?$/ }).tap();
  const chat = page.locator('main.chat');
  await chat.getByText('Could you look at the welcome words today?').waitFor();
  await chat.getByText('The launch page is ready to read.').waitFor();
  await shot('2-chat');
  if (role === 'viewer') assert.equal(await chat.locator('.vc-send').count(), 0, 'a Viewer has no Send');
  else {
    const box = chat.getByRole('textbox', { name: 'Message', exact: true });
    await box.tap();
    await box.fill('I read them. The first line is too long.');
    // The keyboard: iOS leaves the page its size and says how much of it is still in sight.
    const keyboard = (height) => page.evaluate((height) => {
      if (height) Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => height }); else delete visualViewport.height;
      visualViewport.dispatchEvent(new Event('resize'));
    }, height);
    const places = () => page.evaluate(() => [document.querySelector('.app-bar').getBoundingClientRect().top, document.querySelector('main.chat .vc-send').getBoundingClientRect().bottom]);
    await keyboard(510);
    const [top, send] = await places();
    assert.ok(top === 0 && send <= 510, `${role}: with the keyboard up the bar is at ${top} and Send ends at ${send} of 510`);
    await shot('3-keyboard');
    await chat.locator('.vc-send').tap();
    // Out of `pending` once the project has it.
    await chat.locator('.msg.me:not(.pending)').getByText('I read them. The first line is too long.').waitFor();
    assert.deepEqual(page.context().sent, ['I read them. The first line is too long.']);
    await keyboard(0);
    assert.ok((await places())[1] > 700, 'the page takes its height back');
    await shot('4-sent');
  }
  await page.getByRole('button', { name: 'Agents', exact: true }).tap();
  await page.locator('aside.panel').getByRole('button', { name: 'Details for eng' }).waitFor();
  await shot('5-agents');
  await page.getByRole('button', { name: 'Agents', exact: true }).tap();
  await page.locator('.view-toggle button[aria-label^="Build"]').tap();
  await page.locator('main.board .card').getByText('Write the welcome words').waitFor();
  await shot('6-board');
  // iOS ends an app it put away: the next start has a new tab's empty session, and no link to open.
  const again = await page.context().newPage();
  await page.close();
  await again.goto(app);
  // Signed in again with no press, its projects listed; nothing to join a second time, on the page they left.
  await again.getByRole('button', { name: 'Shared project' }).first().tap();
  await again.locator('main.board').waitFor();
  await again.locator('.view-toggle button[aria-label^="Discuss"]').tap();
  await again.locator('main.chat').getByText('The launch page is ready to read.').waitFor();
  assert.deepEqual(errors.filter((e) => !e.startsWith('ResizeObserver loop')), []);
  console.log(`${role}, ${theme}: signed in, opened, read${role === 'viewer' ? '' : ', wrote'}, agents, Board, and opened again`);
  await page.context().close();
}

await manifest();
const browser = await webkit.launch({ proxy });
try {
  await Promise.all([['light', 'owner'], ['dark', 'owner'], ['light', 'collaborator'], ['light', 'viewer']].map((job) => use(browser, ...job)));
} finally { await browser.close(); }
console.log('web phone check passed');
