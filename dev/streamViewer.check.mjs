// npm run build:web && (cd relay && npm run build:redact) && node dev/streamViewer.check.mjs [evidence/live-stream]
// Someone with a live stream's link, start to finish, in the built web app against the real relay under
// `wrangler dev`, both on their production addresses; only Clerk is stood in for. Nothing the project
// hides may reach the page or its network. ONLY=chromium-1280 runs one browser and size, and
// PART=anyone, members or crowded one part.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { collectErrors, noNetwork, webBuild } from './webBuild.mjs';

const dist = webBuild(), proxy = await noNetwork(), relayDir = resolve('relay');
const out = process.argv[2] ?? 'evidence/live-stream';
const { relay, issuer } = WEB_ORIGINS.production;
const app = 'https://app.yoke.is';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };
const env = { RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'live-client', ASSETS: { async fetch(request) {
  const file = resolve(dist, `.${decodeURIComponent(new URL(request.url).pathname)}`);
  if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
  try { return new Response(await readFile(file), { headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' } }); }
  catch { return new Response('Not found', { status: 404 }); }
} } };

const dir = await mkdtemp(join(tmpdir(), 'yoke-live-stream-'));
const children = [];
let log = '';
const run = (command, args) => {
  const child = spawn(command, args, { cwd: relayDir, detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [child.stdout, child.stderr]) s.on('data', c => { log += c; });
  children.push(child);
};
const freePort = async () => {
  const probe = createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise(r => probe.close(r));
  return port;
};
async function until(what, check) {
  for (let i = 0; i < 300; i++) {
    const got = await check().catch(() => undefined);
    if (got) return got;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}\n${log.slice(-4000)}`);
}

const [port, clerkPort] = [await freePort(), await freePort()];
const local = `http://127.0.0.1:${port}`;
const api = async (who, method, path, body, exact) => {
  const r = await fetch(`${local}/api/${path}`, { method, headers: { authorization: `Bearer ${who.token}` }, ...((body || exact) && { body: JSON.stringify(exact ?? { id: randomUUID(), ...body }) }) });
  const text = await r.text();
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};

/** What only the project's members may see. None of it may reach someone watching with Hide on. */
const SECRETS = ['zoe@example.com', '415-555-0134', 'Vera', 'Visitor', 'Payroll', 'zqxv', 'user_visitor'];

/** The relay takes ten new rooms a minute from one person, and a quick machine asks for more. */
async function newRoom(host) {
  for (let left = 7; ; left--) {
    try { return await api(host, 'POST', 'rooms', { org: host.org, guest_scope: 'project' }); }
    catch (e) { if (!left || !e.message.includes('rate_limited')) throw e; }
    await new Promise(r => setTimeout(r, 10_000));
  }
}

/** A project Hana made, with people, an epic, tasks, agents' words and a private channel in it. */
async function project(host, visitor, old = 0) {
  const { room } = await newRoom(host);
  const at = `projects/${room}`;
  let batch;
  const done = Array.from({ length: old }, (_, i) => ({ id: `old-${i}`, title: `Old job ${i}`, status: 'closed', closed_at: new Date(1.7e12 + i * 6e4).toISOString().replace('.000', '') }));
  do batch = await api(host, 'POST', `${at}/import`, undefined, { id: randomUUID(), tasks: done.splice(0, 200), ...(batch ? { import: batch.import } : { first: true }) }); while (done.length);
  const { tasks, comments, memories, import: run } = batch;
  await api(host, 'POST', `${at}/import/finish`, { import: run, tasks, comments, memories });
  await api(host, 'PATCH', `${at}/name`, { name: 'Garden' });
  await api(host, 'POST', `${at}/invites`, { email: 'vera@example.com', role: 'collaborator' });
  await api(visitor, 'POST', `${at}/join`, {});
  const task = async fields => (await api(host, 'POST', `${at}/tasks`, fields)).id;
  const epic = await task({ title: 'Spring planting', issue_type: 'epic', priority: 1, description: 'Beds, seeds and water.' });
  const seeds = await task({ title: 'Order the seeds from zoe@example.com', priority: 1, parent: epic, description: 'Call 415-555-0134 first.', assignee: 'Vera Visitor' });
  await task({ title: 'Plan the beds', priority: 2, parent: epic, status: 'in_progress', assignee: 'fern' });
  await api(visitor, 'POST', `${at}/tasks/${seeds}/comments`, { text: 'zqxv comment' });
  const { id: design } = await api(host, 'POST', `${at}/channels`, { name: 'Design' });
  const { id: payroll } = await api(host, 'POST', `${at}/channels`, { name: 'Payroll', people: ['user_visitor'] });
  const say = (who, text, channel = 'general', more = {}) => api(who, 'POST', `${at}/messages`, { text, channel, ...more });
  await say(host, 'Welcome. The beds go in on Monday.');
  await say(visitor, 'Write to zoe@example.com about the seeds. **Bold** and `zoe@example.com` in code.');
  await say(host, 'The beds are drawn up.', 'general', { agent: 'fern' });
  await say(host, 'Drawings go here.', design);
  await say(visitor, 'zqxv salaries', payroll);
  return { room, at, epic, seeds, design, payroll, say, task };
}
async function stream(host, room, visibility = 'anyone') {
  const id = randomBytes(16).toString('hex'), token = randomBytes(32).toString('hex'), at = `rooms/${room}/streams/${id}`;
  await api(host, 'PUT', at, undefined, { visibility, hide: visibility === 'anyone', token_hash: createHash('sha256').update(Buffer.from(token, 'hex')).digest('hex') });
  return { id, token, at, link: `${app}/live/${room}/${id}#t=${token}` };
}

/** A browser whose production addresses are the local relay and the built app. `heard` keeps all the relay sends it. */
async function browserFor(type, viewport, who) {
  const browser = await type.launch({ proxy });
  const context = await browser.newContext({ viewport });
  const problems = [], heard = [], signIn = { stays: false };
  const cors = { 'access-control-allow-origin': app, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  await context.routeWebSocket(url => url.href.startsWith(relay.replace('https', 'wss')), ws => {
    const up = new WebSocket(ws.url().replace(relay.replace('https', 'wss'), local.replace('http', 'ws')));
    const queue = [];
    ws.onMessage(m => up.readyState === 1 ? up.send(m) : queue.push(m));
    up.onopen = () => queue.splice(0).forEach(m => up.send(m));
    up.onmessage = e => { heard.push(String(e.data)); ws.send(e.data); };
    up.onclose = e => ws.close({ code: e.code === 1006 ? 1011 : e.code, reason: e.reason });
    ws.onClose(() => up.close());
  });
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === app) {
      const r = await worker.fetch(new Request(url, { method: request.method() }), env);
      return route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) });
    }
    // yoke.is's sign-in page is checked in webArrival.check.mjs. Here it passes straight on to the OAuth step.
    if (url.origin === relay && url.pathname === '/sign-in' && signIn.stays) return route.fulfill({ contentType: 'text/html', body: '<h1>Sign-in page</h1>' });
    if (url.origin === relay && url.pathname === '/sign-in')
      return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify([...url.searchParams.values()].find(v => v.startsWith(issuer)) ?? app)})</script>` });
    if (url.origin === relay) {
      const body = request.postDataBuffer();
      const r = await fetch(local + url.pathname + url.search, { method: request.method(), headers: { ...request.headers(), origin: app }, ...(body && { body }) });
      const answer = Buffer.from(await r.arrayBuffer());
      heard.push(answer.toString());
      return route.fulfill({ status: r.status, headers: Object.fromEntries([...r.headers].filter(([k]) => !/^content-(encoding|length)|^transfer/.test(k))), body: answer });
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.origin === issuer && url.pathname === '/oauth/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('state', url.searchParams.get('state')); back.searchParams.set('code', 'code');
      return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(back.href)})</script>` });
    }
    if (url.origin === issuer && url.pathname === '/oauth/token') return route.fulfill({ headers: cors, json: { access_token: who.token, refresh_token: 'refresh', expires_in: 3600 } });
    if (url.origin === issuer && url.pathname === '/oauth/userinfo') return route.fulfill({ headers: cors, json: { sub: JSON.parse(Buffer.from(who.token.split('.')[1], 'base64url')).sub, name: who.name } });
    if (url.origin === issuer) return route.fulfill({ headers: cors, json: {} });
    problems.push(`unexpected request: ${url.origin}${url.pathname}`);
    return route.abort();
  });
  const page = await context.newPage();
  collectErrors(page, problems);
  // What the page is still asking for is dropped with it: the relay may stop before it answers.
  const close = async () => { await context.unrouteAll({ behavior: 'ignoreErrors' }); await browser.close(); };
  return { close, context, page, problems, heard, signIn };
}


const fits = async page => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'the page is wider than the window');
/** Nothing here writes: no box to type in, no control that changes the project. */
async function readOnly(page) {
  assert.deepEqual(await page.locator('textarea, [contenteditable="true"], input:not([type=checkbox]):not([type=radio]):not([type=search])').evaluateAll(els => els.filter(e => e.checkVisibility()).map(e => e.outerHTML)), [], 'something to type in');
  assert.equal(await page.locator('[draggable="true"]').count(), 0, 'something to drag');
  for (const name of [/^Reply/, /^Leave/, /^Join/, /^Catch up/, /^Add project/, /^Help$/, /^Sign up/, /^Invite/, /^Write about/, /^Secret link/, /^Add (task|epic)/, /^Close task/, /^Delete/, /^React/])
    assert.equal(await page.getByRole('button', { name }).count(), 0, `a button named ${name}`);
}
const kept = page => page.evaluate(async () => {
  // The page's own names for these are its in-memory ones, so the browser's are read through a new frame.
  const frame = document.body.appendChild(document.createElement('iframe')), { localStorage: l, sessionStorage: s } = frame.contentWindow;
  const got = { local: { ...l }, session: { ...s }, databases: (await indexedDB.databases()).map(d => d.name) };
  frame.remove();
  return got;
});

async function anyone(name, type, viewport, host, visitor) {
  const size = `${viewport.width}x${viewport.height}`, narrow = viewport.width < 600;
  const p = await project(host, visitor), s = await stream(host, p.room);
  const b = await browserFor(type, viewport, visitor), { page, problems, heard } = b;
  const shot = async what => { await fits(page); await page.screenshot({ path: `${out}/${name}-${size}-${what}.png` }); };
  const banner = page.locator('.live-banner');
  const card = id => page.locator(`.card[data-bead="${id}"], [data-bead="${id}"]`).first();
  const view = async (label) => { await page.locator(`.view-toggle button[aria-label^="${label}"]`).click(); };
  try {
    // The address the app's own code first sees, before anything is drawn.
    await page.addInitScript(() => { const seen = window.__seen = []; new MutationObserver(() => { if (document.querySelector('.live-screen')) seen.push(location.href); }).observe(document, { childList: true, subtree: true }); });
    await page.goto(s.link);
    await page.getByText('The beds go in on Monday.').waitFor({ timeout: 20_000 });
    assert.deepEqual((await page.evaluate(() => window.__seen)).filter(u => u.includes('#')), [], 'the token is out of the address before the page draws');
    await banner.getByText('Live: watching Garden').waitFor();
    await readOnly(page);
    assert.equal(await page.locator('.msg .redacted, .reply-body .redacted, .chat .redacted').count() > 1, true, 'the hidden words are blurred');
    await shot('1-chat');

    await p.say(host, 'Water them tonight.');
    await page.getByText('Water them tonight.').waitFor({ timeout: 3000 });
    // One that holds nothing but hidden words, live.
    await p.say(visitor, 'zoe@example.com');
    await page.locator('.chat .redacted[data-kind=e]').nth(2).waitFor({ timeout: 3000 });

    await page.getByRole('button', { name: 'Design' }).first().click();
    await page.getByText('Drawings go here.').waitFor();
    await page.getByRole('button', { name: 'Threads' }).first().click();
    await page.waitForTimeout(300);
    await readOnly(page);
    await page.getByRole('button', { name: 'General' }).first().click();

    await view('Build');
    await page.getByText('Plan the beds').first().waitFor();
    await readOnly(page);
    await shot('2-board');
    await card(p.epic).click();
    const drawer = page.locator('.drawer');
    await drawer.getByText('Beds, seeds and water.').waitFor();
    await readOnly(page);
    await shot('3-epic');
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    await drawer.waitFor({ state: 'detached' });
    await page.getByText('Order the seeds from').first().click();
    await drawer.locator('.desc .redacted').waitFor();
    await readOnly(page);
    await shot('4-task');
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    await drawer.waitFor({ state: 'detached' });
    await api(host, 'PATCH', `${p.at}/tasks/${p.seeds}`, { title: 'Order the bulbs', status: 'in_progress' });
    await page.getByText('Order the bulbs').first().waitFor({ timeout: 3000 });

    await view('Discuss');
    if (narrow) { await page.getByRole('button', { name: 'Agents' }).first().click(); }
    await page.getByText(/^fern · Hana Host's$/).filter({ visible: true }).waitFor();
    await shot('5-agents');
    if (narrow) await page.keyboard.press('Escape');

    // Whatever was hidden came neither to the page nor over its network.
    const html = await page.content(), wire = heard.join('\n');
    for (const secret of SECRETS) {
      assert.equal(html.includes(secret), false, `the page has ${secret}`);
      assert.equal(wire.includes(secret), false, `the network had ${secret}`);
    }
    assert.equal(wire.includes(p.payroll), false, 'nothing names the private channel');
    assert.deepEqual(html.match(/.{0,120}[\uE000\uE001].{0,40}/g), null, 'a placeholder is drawn as characters');
    assert.deepEqual(await kept(page), { local: {}, session: {}, databases: [] }, 'nothing is kept in the browser');

    // The token writes nothing, on any route or over the socket.
    for (const [method, path] of [['POST', 'messages'], ['POST', 'tasks'], ['PATCH', `tasks/${p.seeds}`]])
      for (const at of [`${p.at}/streams/${s.id}/${path}`, `${p.at}/${path}`]) {
        const r = await fetch(`${local}/api/${at}`, { method, headers: { 'x-yoke-stream-token': s.token, 'content-type': 'application/json' }, body: JSON.stringify({ id: randomUUID(), text: 'x', title: 'x', channel: 'general' }) });
        assert.ok(r.status >= 400, `${method} ${at}: ${r.status}`);
      }

    const { number } = await api(host, 'PATCH', s.at, undefined, { state: 'paused' });
    await banner.getByText('Paused').waitFor({ timeout: 5000 });
    await page.waitForTimeout(200);
    await shot('6-paused');
    await api(host, 'PATCH', s.at, undefined, { state: 'live', undoes: number });
    await banner.getByText('Live: watching Garden').waitFor({ timeout: 10_000 });

    await api(host, 'DELETE', s.at);
    await page.getByRole('heading', { name: 'This live stream has ended' }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator('#app').count(), 0, 'nothing of the project is left');
    assert.equal((await page.content()).includes('Water them tonight.'), false);
    await shot('7-ended');
    await page.reload();
    await page.getByRole('heading', { name: 'Open the live stream’s link again' }).waitFor();
    await shot('8-reloaded');
    assert.deepEqual(problems, []);
    console.log(`${name} ${size}: a stream for anyone passed.`);
  } catch (e) { await page.screenshot({ path: `${out}/${name}-${size}-failed.png` }).catch(() => {}); throw Object.assign(e, { message: `${name} ${size}: ${e.message}\n${problems.join('\n')}` }); } finally { await b.close(); }
}

/** Only the project's members: someone signed out signs in and comes back to it, and someone else is told. */
async function members(name, type, viewport, host, visitor, guest) {
  const size = `${viewport.width}x${viewport.height}`;
  const p = await project(host, visitor), s = await stream(host, p.room, 'members');
  for (const [who, member] of [[visitor, true], [guest, false]]) {
    const b = await browserFor(type, viewport, who), { page, problems } = b;
    const shot = async what => { await fits(page); await page.screenshot({ path: `${out}/${name}-${size}-${what}.png` }); };
    try {
      await page.goto(s.link);
      const start = page.getByRole('button', { name: 'Sign in', exact: true });
      await start.waitFor({ timeout: 20_000 });
      assert.deepEqual((await kept(page)).session, {}, 'the link is kept only once its person signs in');
      if (member) {
        await shot('9-sign-in');
        // Back from the sign-in page is back at the stream's, with its link still working.
        b.signIn.stays = true;
        await start.click();
        await page.getByRole('heading', { name: 'Sign-in page' }).waitFor();
        await page.goBack();
        await start.waitFor();
        assert.deepEqual(Object.keys((await kept(page)).session).filter(k => k.startsWith('yoke.web')), []);
        b.signIn.stays = false;
      }
      await start.click();
      if (member) {
        await page.getByText('The beds go in on Monday.').waitFor({ timeout: 20_000 });
        // A member sees what the project says, but none of its private channels.
        await page.getByText('zoe@example.com').first().waitFor();
        assert.equal(await page.locator('.redacted').count(), 0);
        assert.equal((await page.content()).includes('Payroll'), false);
        await readOnly(page);
        await shot('10-member');
      } else {
        await page.getByRole('heading', { name: 'This live stream is for project members' }).waitFor({ timeout: 20_000 });
        await shot('11-members-only');
      }
      const { local: stored, session, databases } = await kept(page);
      assert.equal(JSON.stringify([stored, session]).includes(s.token), false, 'the token left the tab once sign-in was back');
      assert.deepEqual([stored, databases], [{}, []]);
      assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, `/live/${p.room}/${s.id}`);
      if (member) {
        await api(host, 'DELETE', `${p.at}/members/user_visitor`);
        await page.getByRole('heading', { name: 'This live stream is for project members' }).waitFor({ timeout: 30_000 });
        assert.equal(await page.locator('#app').count(), 0);
      }
      assert.deepEqual(problems, []);
    } catch (e) { await page.screenshot({ path: `${out}/${name}-${size}-failed-members.png` }).catch(() => {}); throw Object.assign(e, { message: `${name} ${size} members: ${e.message}\n${problems.join('\n')}` }); } finally { await b.close(); }
  }
  console.log(`${name} ${size}: a stream for members passed.`);
}

/** More tasks than the board has room for, more messages than two pages, and more viewers than it takes. */
async function crowded(name, type, viewport, host, visitor) {
  const size = `${viewport.width}x${viewport.height}`;
  const p = await project(host, visitor, 1200), s = await stream(host, p.room);
  for (let i = 1; i <= 230; i++) await p.say(host, `Line ${i} of the day.`);
  const { omitted } = await (await fetch(`${local}/api/${p.at}/streams/${s.id}/tasks`, { headers: { 'x-yoke-stream-token': s.token } })).json();
  assert.ok(omitted > 0, 'some tasks are left out');
  const b = await browserFor(type, viewport, visitor), { page, problems } = b, watching = [];
  try {
    await page.goto(s.link);
    await page.getByText('Line 230 of the day.').waitFor({ timeout: 20_000 });
    const first = page.getByText('Welcome. The beds go in on Monday.');
    // Up to the first message there is, a page at a time, as someone scrolling does.
    for (let i = 0; i < 40 && !await first.isVisible().catch(() => false); i++) {
      const earlier = page.getByRole('button', { name: /earlier/i }).first();
      if (await earlier.isVisible().catch(() => false)) await earlier.click().catch(() => {});
      const box = await page.getByText(/^Line \d+ of the day\.$/).first().boundingBox();
      await page.mouse.move(Math.max(60, box?.x ?? 200) + 20, viewport.height / 2);
      await page.mouse.wheel(0, -3000);
      // The thread is drawn again only once whoever reads it has stopped.
      await page.waitForTimeout(700);
    }
    assert.equal(await first.isVisible(), true, 'the first message comes with scrolling up');
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    await page.getByText(`${omitted} more tasks not in the live stream`).waitFor();
    await fits(page);
    await page.screenshot({ path: `${out}/${name}-${size}-12-omitted.png` });
    for (let i = 0; i < 99; i++) {
      const ws = new WebSocket(`${local.replace('http', 'ws')}/api/projects/${p.room}/streams/${s.id}/ws`);
      watching.push(ws);
      await new Promise((ok, no) => {
        ws.onopen = () => ws.send(JSON.stringify({ type: 'watch', token: s.token }));
        ws.onmessage = e => { if (JSON.parse(e.data).type === 'hello') ok(); };
        ws.onclose = e => no(new Error(`viewer ${i + 2} was refused: ${e.code}`));
      });
    }
    const late = await b.context.newPage();
    await late.goto(s.link);
    await late.getByRole('heading', { name: 'This live stream is full' }).waitFor({ timeout: 10_000 });
    await late.screenshot({ path: `${out}/${name}-${size}-13-full.png` });
    watching.pop().close();
    await until('a place', async () => {
      if (await late.getByRole('button', { name: 'Try again' }).isVisible()) await late.getByRole('button', { name: 'Try again' }).click();
      return late.locator('.live-banner').isVisible();
    });
    assert.deepEqual(problems, []);
    console.log(`${name} ${size}: a crowded stream passed.`);
  } catch (e) { await page.screenshot({ path: `${out}/${name}-${size}-failed-crowded.png` }).catch(() => {}); throw Object.assign(e, { message: `${name} ${size} crowded: ${e.message}\n${problems.join('\n')}` }); } finally { for (const ws of watching) ws.close(); await b.close(); }
}

await mkdir(out, { recursive: true });
try {
  run(process.execPath, ['scripts/fake-clerk.mjs', dir, String(clerkPort)]);
  const [host, visitor] = await until('the stand-in Clerk', () => Promise.all(['host.json', 'visitor.json'].map(async f => JSON.parse(await readFile(join(dir, f), 'utf8')))));
  const guest = { token: /TEST_GUEST_TOKEN=(\S+)/.exec(await readFile(join(dir, 'app.env'), 'utf8'))[1], org: host.org, name: 'Gus Guest' };
  run(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--env=', '--env-file', join(dir, 'relay.env'), '--port', String(port), '--inspector-port', '0', '--ip', '127.0.0.1', '--persist-to', join(dir, 'state'), '--var', `NODE_SERVER_ORIGIN:${local}`, '--show-interactive-dev-session=false']);
  await until('the relay', async () => (await fetch(`${local}/api/health`)).ok);
  for (const [name, type] of Object.entries({ chromium, webkit }))
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }])
      if (!process.env.ONLY || process.env.ONLY === `${name}-${viewport.width}`) {
        const people = [{ ...host, name: 'Hana Host' }, { ...visitor, name: 'Vera Visitor' }, guest];
        for (const [part, check] of Object.entries({ anyone, members, crowded })) if (!process.env.PART || process.env.PART === part) await check(name, type, viewport, ...people);
      }
} catch (e) { console.error(e.stack); console.error(log.slice(-1500)); process.exitCode = 1; } finally {
  for (const c of children) { try { process.kill(-c.pid, 'SIGTERM'); } catch { /* already gone */ } }
  await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}
