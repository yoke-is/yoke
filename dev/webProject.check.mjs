// npm run build:web && node dev/webProject.check.mjs [OUT_DIR]
// Someone with only an email address, start to finish: invited, signed in at app.yoke.is, joined, and at
// work in a project that is on the server, in Chromium and WebKit at desktop and phone width. The web app
// is the built one and the relay is the real Worker under `wrangler dev`, both on their production
// addresses; only Clerk is stood in for. YOKE_RELAY_DIR runs another checkout's relay/; PART=landing runs only the signed-in landing.
import { screenshotFolder } from './screenshotFolder.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign as signed } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { collectErrors, noNetwork, webBuild } from './webBuild.mjs';

const dist = webBuild(), proxy = await noNetwork(), relayDir = resolve(process.env.YOKE_RELAY_DIR ?? 'relay');
const { relay, issuer } = WEB_ORIGINS.production;
const app = 'https://app.yoke.is';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };
const env = { RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'project-client', ASSETS: { async fetch(request) {
  const file = resolve(dist, `.${decodeURIComponent(new URL(request.url).pathname)}`);
  if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
  try { return new Response(await readFile(file), { headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' } }); }
  catch { return new Response('Not found', { status: 404 }); }
} } };

const dir = await mkdtemp(join(tmpdir(), 'yoke-web-project-'));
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
const api = async (who, method, path, body) => {
  const r = await fetch(`${local}/api/${path}`, { method, headers: { authorization: `Bearer ${who.token}` }, ...(body && { body: JSON.stringify({ id: randomUUID(), ...body }) }) });
  const text = await r.text();
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};

/** A project Hana made, with tasks, a channel and some talk in it, and Vera's address, or another, invited. */
async function project(host, role, email = 'vera@example.com') {
  const { room } = await api(host, 'POST', 'rooms', { org: host.org, guest_scope: 'project' });
  const at = `projects/${room}`;
  const { tasks, comments, memories, import: run } = await api(host, 'POST', `${at}/import`, { tasks: [], first: true });
  await api(host, 'POST', `${at}/import/finish`, { import: run, tasks, comments, memories });
  await api(host, 'PATCH', `${at}/name`, { name: 'Garden' });
  for (const t of [{ title: 'Order the seeds', priority: 1 }, { title: 'Plan the beds', priority: 2 }]) await api(host, 'POST', `${at}/tasks`, t);
  const { id: design } = await api(host, 'POST', `${at}/channels`, { name: 'Design' });
  await api(host, 'POST', `${at}/messages`, { text: 'Welcome. The beds go in on Monday.', channel: 'general' });
  await api(host, 'POST', `${at}/messages`, { text: 'Drawings go here.', channel: design });
  await api(host, 'POST', `${at}/invites`, { email, role });
  return { room, at, design };
}

/** `who`'s Mac, as its node joins: paired, then on its control connection, following `room`. */
async function mac(who, room) {
  const { user } = who, machine = randomUUID();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { x: key } = publicKey.export({ format: 'jwk' });
  const sign = text => signed(null, Buffer.from(text), privateKey).toString('base64url');
  const { nonce } = await api(who, 'POST', 'nodes/challenge', {});
  const { node } = await api(who, 'POST', 'nodes', { key, machine, name: 'Mac', nonce, sig: sign(`yoke-node-pair/1\n${user}\n${nonce}\n${machine}\n${key}`) });
  const ws = new WebSocket(`${local.replace('http', 'ws')}/api/nodes/connect?user=${user}`), got = [];
  ws.onmessage = e => got.push(JSON.parse(e.data));
  const heard = (type, is = () => true) => until(`${type} on the Mac, among ${JSON.stringify(got)}`, async () => got.find(m => m.type === type && is(m)));
  const challenge = await heard('challenge');
  ws.send(JSON.stringify({ type: 'auth', node: node.id, sig: sign(`yoke-node-connect/1\n${local}\n${user}\n${node.id}\n${challenge.nonce}`) }));
  await heard('hello');
  ws.send(JSON.stringify({ type: 'attach', project: room, since: 0 }));
  await heard('live');
  return {
    async say(type, fields) {
      const id = randomUUID();
      ws.send(JSON.stringify({ type, project: room, id, ...fields }));
      const { status, body } = await heard('answer', m => m.id === id);
      assert.equal(status, 200, `${type}: ${JSON.stringify(body)}`);
      return body;
    },
    // Its person unpairs it: what it held goes back to the board at once.
    gone: () => api(who, 'DELETE', `nodes/${node.id}`),
  };
}

async function browserFor(type, viewport, who) {
  const browser = await type.launch({ proxy });
  const context = await browser.newContext({ viewport });
  const problems = [];
  const cors = { 'access-control-allow-origin': app, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  await context.routeWebSocket(url => url.href.startsWith(relay.replace('https', 'wss')), ws => {
    const up = new WebSocket(ws.url().replace(relay.replace('https', 'wss'), local.replace('http', 'ws')));
    const queue = [];
    ws.onMessage(m => up.readyState === 1 ? up.send(m) : queue.push(m));
    up.onopen = () => queue.splice(0).forEach(m => up.send(m));
    up.onmessage = e => ws.send(e.data);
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
    if (url.origin === relay && url.pathname === '/sign-in')
      return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify([...url.searchParams.values()].find(v => v.startsWith(issuer)) ?? app)})</script>` });
    if (url.origin === relay) {
      const body = request.postDataBuffer();
      const r = await fetch(local + url.pathname + url.search, { method: request.method(), headers: { ...request.headers(), origin: app }, ...(body && { body }) });
      return route.fulfill({ status: r.status, headers: Object.fromEntries([...r.headers].filter(([k]) => !/^content-(encoding|length)|^transfer/.test(k))), body: Buffer.from(await r.arrayBuffer()) });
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
  return { close, page, problems };
}

async function check(name, type, viewport, host, visitor) {
  const size = `${viewport.width}x${viewport.height}`;
  const p = await project(host, 'collaborator');
  const { close, page, problems } = await browserFor(type, viewport, visitor);
  const shot = what => page.screenshot({ path: `${out}/${name}-${size}-${what}.png` });
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing is wider than the window');
  const chat = page.locator('.thread, .messages, main').first();
  try {
    await page.goto(app);
    await page.getByRole('button', { name: 'Sign up or log in', exact: true }).click();
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    const invite = page.locator('.web-invites');
    await invite.getByText('Hana Host invited you to Garden as a Collaborator.').waitFor({ timeout: 20_000 });
    await fits(); await shot('1-invited');
    await invite.getByRole('button', { name: 'Join Garden' }).click();
    await chat.getByText('Welcome. The beds go in on Monday.').waitFor({ timeout: 20_000 });
    await invite.waitFor({ state: 'detached' });

    const composer = page.locator('.vc-box [contenteditable]').first();
    await composer.fill('Hello from a browser'); await composer.press('Enter');
    await until('the message on the server', async () => (await api(host, 'GET', `${p.at}/channels/general/messages`)).messages.some(m => m.data.text === 'Hello from a browser'));
    await page.locator('.msg.me:not(.pending)').getByText('Hello from a browser').waitFor();
    // What someone else writes shows without a reload.
    await api(host, 'POST', `${p.at}/messages`, { text: 'Good to have you here.', channel: 'general' });
    await chat.getByText('Good to have you here.').waitFor();
    assert.equal(await page.getByText(/Waiting for|Not filed yet/).count(), 0, 'a message to people waits on nobody');
    await fits(); await shot('2-chat');

    await page.locator(`[data-channel="${p.design}"]`).click();
    await chat.getByText('Drawings go here.').waitFor();
    assert.equal(await page.getByText('Hello from a browser').count(), 0);
    await fits(); await shot('3-channel');

    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    await page.getByText('Order the seeds').first().waitFor();
    await api(host, 'POST', `${p.at}/tasks`, { title: 'Water the lawn' });
    await page.getByText('Water the lawn').first().waitFor();
    await fits(); await shot('4-board');

    // They work on it: a new task, then who has it, where it stands and a message about it.
    await page.getByRole('button', { name: 'New task', exact: true }).click();
    await page.getByRole('textbox', { name: 'New task' }).fill('Paint the fence');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    // Adding it opens it.
    await page.locator('.drawer .title-edit[title="Paint the fence"]').waitFor();
    await page.getByRole('combobox', { name: 'Responsible' }).selectOption('Vera Visitor');
    const made = async () => (await api(host, 'GET', `${p.at}/tasks`)).tasks.find(t => t.title === 'Paint the fence');
    await until('who has the task', async () => (await made()).assignee === 'Vera Visitor');
    await page.getByRole('combobox', { name: 'Status' }).selectOption('in_progress');
    await until('where the task stands', async () => (await made()).status === 'in_progress');
    // Writing about the task posts in the project chat, naming the task.
    await page.getByRole('textbox', { name: 'Message about this task' }).fill('White, two coats.');
    await page.locator('.drawer .task-compose .vc-send').click();
    const said = await until('the message about the task', async () => (await api(host, 'GET', `${p.at}/channels/general/messages`)).messages.find(m => m.data.text?.endsWith('White, two coats.')));
    assert.match(said.data.text, /^re: task-\S+ White, two coats\.$/);
    assert.equal(said.by, 'user_visitor');
    // A comment made elsewhere shows in the open task.
    await api(host, 'POST', `${p.at}/tasks/${(await made()).id}/comments`, { text: 'Thank you.' });
    await page.locator('.drawer').getByText('Thank you.').waitFor({ timeout: 15_000 });
    assert.equal(await page.getByText(/Concierge|project owner/).count(), 0, 'nothing speaks of a Mac this project is not on');
    await fits(); await shot('5-task');
    // A task someone else adds redraws the panel: a title half typed there isn't saved until it is done.
    const title = page.locator('.drawer .title-edit'), saves = [];
    page.on('request', r => r.method() === 'PATCH' && saves.push(r.postDataJSON().title));
    await title.evaluate(e => { e.focus(); e.setSelectionRange(e.value.length, e.value.length); window.typedIn = e; });
    await page.keyboard.type(' whi');
    await api(host, 'POST', `${p.at}/tasks`, { title: 'Rake the leaves' });
    await until('the redraw', () => page.evaluate(() => !window.typedIn.isConnected));
    await page.keyboard.type('te'); await page.keyboard.press('Enter');
    await until('the whole title', async () => (await api(host, 'GET', `${p.at}/tasks`)).tasks.some(t => t.title === 'Paint the fence white'));
    assert.deepEqual(saves, ['Paint the fence white']);

    // Agents on two Macs: one takes a task, its Mac goes, the other takes it over, and it is stopped and allowed again.
    await page.locator('.drawer button.close').click();
    const { id: hedge } = await api(host, 'POST', `${p.at}/tasks`, { title: 'Trim the hedge' });
    const hanas = await mac({ ...host, user: 'user_host' }, p.room), veras = await mac({ ...visitor, user: 'user_visitor' }, p.room);
    await hanas.say('take', { task: hedge, agent: 'app' });
    const card = page.locator(`.card[data-bead="${hedge}"]`), lease = page.locator('.drawer .task-lease');
    await card.click();
    await lease.getByText("app on Hana Host's Mac has this task.").waitFor();
    assert.equal(await lease.getByRole('button').count(), 0, "someone else's work isn't theirs to stop");
    await hanas.gone();
    await lease.getByText("Nobody can say whether app's work on this on Hana Host's Mac ended. Another agent may take it over.").waitFor();
    const { fence } = await veras.say('take', { task: hedge, agent: 'web' });
    const over = "web on your Mac took this over from app on Hana Host's Mac just now.";
    await lease.getByText(over).waitFor();
    await until('who has it, on the open task', async () => await page.getByRole('combobox', { name: 'Responsible' }).inputValue() === 'web');
    await fits(); await shot('6-taken-over');
    await lease.getByRole('button', { name: 'Stop: Trim the hedge' }).press('Enter');
    await lease.getByText("Not stopped yet: your Mac hasn't answered, and web may still be working.").waitFor();
    await until('the keyboard on how the Stop stands', () => page.evaluate(() => document.activeElement?.matches('.task-lease-lines')));
    await card.getByText('Not stopped yet').waitFor({ state: 'attached' });
    assert.equal((await api(host, 'GET', `${p.at}/leases`)).leases[0].state, 'stopping');
    await fits(); await shot('7-not-stopped');
    await veras.say('stopped', { task: hedge, fence, outcome: 'cancelled' });
    await lease.getByText('Stopped: web is no longer working on this.').waitFor();
    assert.ok(await page.evaluate(() => document.activeElement?.matches('.task-lease-lines')), 'the keyboard is not on Allow again');
    await fits(); await shot('8-stopped');
    // Someone who opens the project now reads the same.
    await page.reload();
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    await card.getByText('Stopped', { exact: true }).waitFor({ timeout: 20_000 });
    await shot('9-stopped-card');
    await card.click();
    await lease.getByText("web on your Mac took this over from app on Hana Host's Mac").waitFor();
    await lease.getByRole('button', { name: 'Allow again: Trim the hedge' }).press('Enter');
    await lease.waitFor({ state: 'detached' });
    assert.ok(await page.evaluate(() => document.activeElement?.matches('.drawer-head .pill-open')), 'the keyboard stays in the task');
    await until('the task back on the board', async () => (await api(host, 'GET', `${p.at}/tasks/${hedge}`)).task.status === 'open');
    await veras.gone();

    // A new window has it under the person's own projects, on this account alone.
    await page.reload();
    await page.getByText('Garden').first().waitFor({ timeout: 20_000 });

    await api(host, 'DELETE', `${p.at}/members/user_visitor`);
    await page.getByText("You're no longer in Garden.").waitFor({ timeout: 20_000 });
    assert.equal(await page.getByText('Welcome. The beds go in on Monday.').count(), 0);
    await shot('10-removed');
    assert.deepEqual(problems, []);
    console.log(`${name} ${size}: invited, joined, chat, channel, board, its tasks, a takeover, a Stop, reload and removal passed.`);
  } catch (e) { await shot('failed').catch(() => {}); throw Object.assign(e, { message: `${name} ${size}: ${e.message}\n${problems.join('\n')}` }); } finally { await close(); }
}

/** The person who made the project runs it from a browser too. */
async function creator(name, type, viewport, host, visitor) {
  const size = `${viewport.width}x${viewport.height}`;
  const p = await project(host, 'viewer');
  await api(host, 'PATCH', `${p.at}/name`, { name: `Orchard ${size} ${name}` });
  const { close, page, problems } = await browserFor(type, viewport, host);
  const shot = what => page.screenshot({ path: `${out}/${name}-${size}-${what}.png` });
  try {
    await page.goto(app);
    await page.getByRole('button', { name: 'Sign up or log in', exact: true }).click();
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.locator('.vc-box [contenteditable]').first().waitFor({ timeout: 20_000 });
    if (viewport.width < 600) await page.getByRole('button', { name: 'Projects', exact: true }).click();
    await page.locator('nav.side .project-switch').click();
    await page.locator('.project-menu').getByText(`Orchard ${size} ${name}`).click();
    const people = page.locator('.server-people');
    await people.getByText('vera@example.com').first().waitFor({ timeout: 20_000 });
    // A message arriving while an address is typed redraws the panel; the box keeps focus and text.
    const box = people.getByRole('textbox', { name: 'Email address to invite' });
    await box.click(); await box.pressSequentially('gus@exa');
    await api(host, 'POST', `${p.at}/messages`, { text: 'A note while you type.', channel: 'general' });
    await page.getByText('A note while you type.').waitFor({ state: 'attached' });
    assert.equal(await box.evaluate(el => document.activeElement === el && el.value), 'gus@exa', 'the invite box keeps focus and what was typed');
    await box.fill('gus@example.com');
    await people.getByRole('combobox', { name: 'Invite as' }).selectOption('viewer');
    await people.getByRole('button', { name: 'Invite', exact: true }).click();
    await people.getByText('Invited gus@example.com. No email was sent').waitFor();
    await people.getByRole('button', { name: 'Withdraw the invite to gus@example.com' }).click();
    await until('the withdrawal', async () => !(await api(host, 'GET', `${p.at}/invites`)).invites.some(i => i.email === 'gus@example.com'));
    await api(visitor, 'POST', `${p.at}/join`, {});
    await people.getByText('Vera Visitor · Viewer').waitFor();
    // Joining used the invite up, and the person who made a project can't leave it.
    await people.getByRole('button', { name: 'Withdraw the invite to vera@example.com' }).waitFor({ state: 'detached' });
    assert.equal(await page.getByText('Leave project').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing is wider than the window');
    await shot('11-people');
    await people.getByRole('button', { name: 'Remove Vera Visitor' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await until('the removal', async () => !(await api(host, 'GET', `${p.at}/members`)).members.some(m => m.id === 'user_visitor'));
    assert.deepEqual(problems, []);
    console.log(`${name} ${size}: the creator's own project, invite, withdraw and remove passed.`);
  } catch (e) { await shot('failed').catch(() => {}); throw Object.assign(e, { message: `${name} ${size} creator: ${e.message}\n${problems.join('\n')}` }); } finally { await close(); }
}

/** Two windows: someone who opened a one-time invite waits, and the project's creator lets them in from another view. PART=waiting runs only this. */
async function waiting(name, type, viewport, host, visitor) {
  const size = `${viewport.width}x${viewport.height}`, phone = viewport.width < 600, title = `Greenhouse ${size} ${name}`;
  const p = await project(host, 'viewer', 'nobody@example.com');
  await api(host, 'PATCH', `${p.at}/name`, { name: title });
  const come = async () => {
    const { secret } = await api(host, 'POST', `rooms/${p.room}/invites`, { role: 'collaborator' });
    assert.equal((await api(visitor, 'POST', `rooms/${p.room}/redeem`, { invite: secret })).admitted, false);
  };
  const them = await browserFor(type, viewport, visitor), owner = await browserFor(type, viewport, host);
  const shot = (who, what) => who.page.screenshot({ path: `${out}/${name}-${size}-${what}.png` });
  const signIn = async ({ page }) => {
    await page.goto(app);
    await page.getByRole('button', { name: 'Sign up or log in', exact: true }).click();
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await choose(page);
  };
  const choose = async page => {
    await page.locator('.app-bar').waitFor({ timeout: 20_000 });
    if (phone) await page.getByRole('button', { name: 'Projects', exact: true }).click();
    await page.locator('nav.side .project-switch').click();
    await page.locator('.project-menu').getByText(title).click();
  };
  try {
    await come();
    await signIn(them);
    const main = them.page.locator('main').first();
    await main.getByText("Hana Host has been asked to let you in but isn't online in this project now.").waitFor({ timeout: 20_000 });
    await shot(them, '13-waiting-away');
    await signIn(owner);
    await main.getByText('Hana Host has been asked to let you in and is online now.').waitFor({ timeout: 20_000 });
    const bar = owner.page.locator('.waiting-bar');
    await bar.getByText(`Vera Visitor is waiting to join ${title}`).waitFor({ timeout: 20_000 });
    // They go and come back while the creator is on the Board.
    await owner.page.locator('.view-toggle button[aria-label^="Build"]').click();
    await api(host, 'DELETE', `${p.at}/members/user_visitor`);
    await bar.waitFor({ state: 'detached', timeout: 5000 });
    await them.page.getByText(`You're no longer in ${title}.`).waitFor({ timeout: 20_000 });
    await come();
    await bar.getByText(`Vera Visitor is waiting to join ${title}`).waitFor({ timeout: 5000 });
    assert.ok(await owner.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing is wider than the window');
    await shot(owner, '14-waiting-owner');
    await them.page.reload();
    await choose(them.page);
    await main.getByText('Hana Host has been asked to let you in and is online now.').waitFor({ timeout: 20_000 });
    await them.page.evaluate(() => { window.notReloaded = true; });
    await shot(them, '15-waiting-here');
    await bar.getByRole('button', { name: 'Let Vera Visitor in' }).click();
    await bar.waitFor({ state: 'detached', timeout: 5000 });
    await main.getByText('Welcome. The beds go in on Monday.').waitFor({ timeout: 5000 });
    assert.equal(await them.page.evaluate(() => window.notReloaded), true, 'let in without a reload');
    await shot(them, '16-let-in');
    assert.deepEqual([...them.problems, ...owner.problems], []);
    console.log(`${name} ${size}: someone waiting shown to the creator on the Board, let in, and in without a reload, passed.`);
  } catch (e) {
    await shot(them, 'failed-waiting').catch(() => {}); await shot(owner, 'failed-owner').catch(() => {});
    throw Object.assign(e, { message: `${name} ${size} waiting: ${e.message}\n${[...them.problems, ...owner.problems].join('\n')}` });
  } finally {
    await them.close(); await owner.close();
    await api(host, 'DELETE', `${p.at}/members/user_visitor`).catch(() => {});
  }
}

/** A leave already on its way keeps the join made by the same person elsewhere. */
async function leaveAgain(name, type, viewport, host, visitor) {
  const p = await project(host, 'collaborator');
  const { close, page, problems } = await browserFor(type, viewport, visitor);
  const size = `${viewport.width}x${viewport.height}`;
  const shot = what => page.screenshot({ path: `${out}/${name}-${size}-leave-${what}.png` });
  let release;
  try {
    await page.goto(app);
    await page.getByRole('button', { name: 'Sign up or log in', exact: true }).click();
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.locator('.web-invites').getByRole('button', { name: 'Join Garden', exact: true }).click({ timeout: 20_000 });
    await page.getByText('Welcome. The beds go in on Monday.', { exact: true }).waitFor({ timeout: 20_000 });
    await shot('open');
    let entered;
    const asked = new Promise(r => { entered = r; });
    const held = new Promise(r => { release = r; });
    let first = true;
    await page.route(`**/api/projects/${p.room}/leave`, async route => {
      if (first) { first = false; entered(); await held; }
      await route.fallback();
    });
    const leave = async () => {
      const offer = page.getByRole('button', { name: 'Leave project…', exact: true });
      if (await offer.count()) await offer.click();
      await page.getByRole('button', { name: 'Leave project', exact: true }).click();
    };
    await leave();
    await Promise.race([asked, new Promise((_, reject) => setTimeout(() => reject(new Error('the leave did not reach its gate')), 15_000))]);
    await api(host, 'POST', `${p.at}/invites`, { email: 'vera@example.com', role: 'collaborator' });
    const newer = await api(visitor, 'POST', `${p.at}/join`, {});
    release();
    await page.getByText("You joined this project again, so Yoke didn't leave it.", { exact: true }).first().waitFor({ timeout: 15_000 });
    assert.equal((await api(visitor, 'GET', `${p.at}/members`)).membership, newer.membership);
    await page.getByRole('button', { name: 'Leave project', exact: true }).waitFor();
    await shot('joined-again');
    await leave();
    await until('the second leave removes that membership', async () => {
      const members = (await api(host, 'GET', `${p.at}/members`)).members;
      return !members.some(m => m.id === 'user_visitor');
    });
    await page.getByRole('button', { name: 'Leave project', exact: true }).waitFor({ state: 'detached' });
    await shot('left');
    assert.deepEqual(problems, []);
    console.log(`${name} ${size}: the first Leave kept the newer join and showed why; the second left it.`);
  } catch (e) { await shot('failed').catch(() => {}); throw e; }
  finally { release?.(); await close(); }
}

/** A waiting join survives a page reload, then a Leave held while the person joins elsewhere. */
async function waitingLeave(name, type, viewport, host, visitor) {
  const { room } = await api(host, 'POST', 'rooms', { org: host.org, guest_scope: 'project' });
  const at = `projects/${room}`;
  const joinAgain = async () => {
    const { secret } = await api(host, 'POST', `rooms/${room}/invites`, { role: 'collaborator', reusable: false });
    return api(visitor, 'POST', `rooms/${room}/redeem`, { invite: secret, name: visitor.name });
  };
  const original = await joinAgain();
  const imported = await api(host, 'POST', `${at}/import`, { tasks: [], first: true });
  await api(host, 'POST', `${at}/import/finish`, imported);
  await api(host, 'PATCH', `${at}/name`, { name: 'Garden' });
  const { close, page, problems } = await browserFor(type, viewport, visitor);
  const shot = what => page.screenshot({ path: `${out}/${name}-${viewport.width}x${viewport.height}-waiting-leave-${what}.png` });
  let release;
  try {
    await page.goto(app);
    await page.getByRole('button', { name: 'Sign up or log in', exact: true }).click();
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.getByRole('button', { name: 'Garden', exact: true }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Leave project…', exact: true }).waitFor({ timeout: 20_000 });
    await page.reload();
    await page.getByRole('button', { name: 'Leave project…', exact: true }).waitFor({ timeout: 20_000 });
    assert.equal((await api(visitor, 'GET', 'projects')).projects.find(p => p.project === room).admitted, false);
    await shot('reopened');
    let entered;
    const asked = new Promise(r => { entered = r; });
    const held = new Promise(r => { release = r; });
    let first = true;
    await page.route(`**/api/rooms/${room}/leave`, async route => {
      if (first) { first = false; entered(); await held; }
      await route.fallback();
    });
    const leave = async () => {
      const offer = page.getByRole('button', { name: 'Leave project…', exact: true });
      if (await offer.count()) await offer.click();
      await page.getByRole('button', { name: 'Leave project', exact: true }).click();
    };
    await leave();
    await Promise.race([asked, new Promise((_, reject) => setTimeout(() => reject(new Error('the waiting leave did not reach its gate')), 15_000))]);
    const newer = await joinAgain();
    assert.notEqual(newer.membership, original.membership);
    const answered = page.waitForResponse(r => r.url().endsWith(`/api/rooms/${room}/leave`) && r.request().method() === 'POST');
    release();
    assert.equal((await answered).status(), 409, 'a reopened waiting Leave must refuse the newer join');
    await page.getByText("You joined this project again, so Yoke didn't leave it.", { exact: true }).first().waitFor({ timeout: 15_000 });
    assert.equal((await api(visitor, 'GET', 'projects')).projects.find(p => p.project === room).membership, newer.membership);
    await shot('joined-again');
    await leave();
    await until('the second waiting Leave removes that membership', async () => !(await api(host, 'GET', `${at}/members`)).members.some(m => m.id === 'user_visitor'));
    await page.getByRole('button', { name: 'Leave project', exact: true }).waitFor({ state: 'detached' });
    await shot('left');
    assert.deepEqual(problems, []);
    console.log(`${name} ${viewport.width}x${viewport.height}: after reload, a waiting project's first Leave kept the newer join; the second left it.`);
  } catch (e) { await shot('failed').catch(() => {}); throw e; }
  finally { release?.(); await close(); }
}

/** Someone signing in with no project, then with one on the server and one still on their Mac: always the app's own layout. */
async function landing(name, type, viewport, host, gus) {
  const size = `${viewport.width}x${viewport.height}`, phone = viewport.width < 600;
  const { close, page, problems } = await browserFor(type, viewport, gus);
  const shot = what => page.screenshot({ path: `${out}/${name}-${size}-${what}.png` });
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing is wider than the window');
  const menu = page.locator('.project-menu');
  const openMenu = async () => {
    if (phone) await page.getByRole('button', { name: 'Projects', exact: true }).click();
    await page.locator('nav.side .project-switch').click();
    await menu.waitFor();
  };
  const made = [];
  try {
    await page.goto(app);
    await page.getByRole('button', { name: 'Sign up or log in', exact: true }).click();
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.locator('.app-bar').waitFor({ timeout: 20_000 });
    await page.locator('main .web-no-projects').getByText('No projects yet').waitFor();
    for (const word of ['Create project', 'Join project']) await page.locator('main .web-choice', { hasText: word }).waitFor();
    if (!phone) await page.locator('nav.side').waitFor();
    await fits(); await shot('8-landing-none');

    const p = await project(host, 'collaborator', 'gus@example.com');
    await api(gus, 'POST', `${p.at}/join`, {});
    made.push([host, `${p.at}/members/user_guest`]);
    const { room: mac } = await api(gus, 'POST', 'rooms', { org: gus.org });
    made.push([gus, `rooms/${mac}`]);
    await api(gus, 'PATCH', `projects/${mac}/name`, { name: 'Flower shop' });
    // Their Mac connects once, as Yoke for Mac does: until then the relay lists the project nowhere.
    await new Promise((up, down) => {
      const ws = new WebSocket(`${local.replace('http', 'ws')}/api/rooms/${mac}/ws`);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: gus.token, since: 0 }));
      ws.onmessage = e => { if (JSON.parse(e.data).type === 'hello') { ws.close(); up(); } };
      ws.onclose = e => down(new Error(`the Mac's connection closed: ${e.code} ${e.reason}`));
    });

    await page.reload();
    await page.locator('main').getByText('Welcome. The beds go in on Monday.').waitFor({ timeout: 20_000 });
    assert.equal(await page.locator('.web-welcome').count(), 0, 'no page before the app');
    await openMenu();
    await menu.getByText('Garden').waitFor(); await menu.getByText('Flower shop').waitFor();
    await fits(); await shot('9-landing-projects');

    await menu.getByText('Flower shop').click();
    const later = page.locator('main').getByText("This project is still on Gus Guest's Mac. It opens fully here once it moves to Yoke's server.");
    await later.waitFor();
    assert.equal(await page.locator('.vc-box').count(), 0, 'nowhere to write in a project that is not open');
    await page.waitForTimeout(5_000);
    assert.ok(await later.isVisible(), 'the line stays');
    await fits(); await shot('10-landing-mac');

    await openMenu();
    await menu.getByText('Garden').click();
    const composer = page.locator('.vc-box [contenteditable]').first();
    await composer.fill(`Gus says hello from ${name}`); await composer.press('Enter');
    await page.locator('.msg.me:not(.pending)').getByText(`Gus says hello from ${name}`).waitFor({ timeout: 20_000 });
    await api(host, 'POST', `${p.at}/messages`, { text: 'Hello Gus.', channel: 'general' });
    await page.locator('main').getByText('Hello Gus.').waitFor();

    // Create and Join from the sidebar, and back to the project.
    await openMenu();
    await page.getByRole('button', { name: 'Add project' }).first().click();
    for (const word of ['Create project', 'Join project']) await page.locator('main .web-choice', { hasText: word }).waitFor();
    await fits(); await shot('11-landing-add');
    await openMenu();
    await menu.getByText('Garden').click();
    await page.locator('main').getByText('Hello Gus.').waitFor();

    // Leaving to sign in for a new project comes back to naming it, with a project of theirs and an invite waiting.
    const waiting = await project(host, 'collaborator', 'gus@example.com');
    const other = await browserFor(type, viewport, gus);
    try {
      const start = other.page.locator('main.web-welcome');
      await other.page.goto(app);
      for (const word of ['Create project', 'Hosted', 'On yoke.is']) await start.locator('button', { hasText: word }).first().click();
      await start.locator('.web-start-yoke').getByRole('button', { name: 'Sign up or log in' }).click();
      await other.page.getByRole('button', { name: 'Log in', exact: true }).click();
      await other.page.locator('.app-bar').waitFor({ timeout: 20_000 });
      await other.page.locator('.web-invites').getByText('Hana Host invited you to Garden').waitFor({ timeout: 20_000 });
      await other.page.locator('main input[name=project-name]').waitFor().catch(() => assert.fail('the name form is lost through sign-in'));
      assert.equal(await other.page.evaluate(() => sessionStorage.getItem('yoke.web.createAfterSignIn')), null, 'taken from the tab once used');
      await other.page.screenshot({ path: `${out}/${name}-${size}-12-create-after-sign-in.png` });
      await other.page.reload();
      await other.page.locator('.vc-box').first().waitFor({ timeout: 20_000 });
      assert.deepEqual(other.problems, []);
    } catch (e) { await other.page.screenshot({ path: `${out}/${name}-${size}-failed-create.png` }).catch(() => {}); throw e; } finally { await other.close(); }
    await api(gus, 'POST', `${waiting.at}/join`, {});
    made.push([host, `${waiting.at}/members/user_guest`]);
    assert.deepEqual(problems, []);
    console.log(`${name} ${size}: the signed-in landing, with no project and with one on the server and one on a Mac, passed.`);
  } catch (e) { await shot('failed').catch(() => {}); throw Object.assign(e, { message: `${name} ${size} landing: ${e.message}\n${problems.join('\n')}` }); } finally {
    await close();
    // The next round starts with no project again.
    for (const [who, path] of made) await api(who, 'DELETE', path);
  }
}

const out = await screenshotFolder(process.argv[2]);
try {
  run(process.execPath, ['scripts/fake-clerk.mjs', dir, String(clerkPort)]);
  const [host, visitor] = await until('the stand-in Clerk', () => Promise.all(['host.json', 'visitor.json'].map(async f => JSON.parse(await readFile(join(dir, f), 'utf8')))));
  const guest = { token: /TEST_GUEST_TOKEN=(\S+)/.exec(await readFile(join(dir, 'app.env'), 'utf8'))[1], org: host.org, name: 'Gus Guest' };
  run(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--env=', '--env-file', join(dir, 'relay.env'), '--port', String(port), '--inspector-port', '0', '--ip', '127.0.0.1', '--persist-to', join(dir, 'state'), '--var', `NODE_SERVER_ORIGIN:${local}`, '--show-interactive-dev-session=false']);
  await until('the relay', async () => (await fetch(`${local}/api/health`)).ok);
  const only = process.env.ONLY;
  let first = true;
  for (const [name, type] of Object.entries({ chromium, webkit }))
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }])
      if ((!only || only === `${name}-${viewport.width}`) && (!['leave', 'waiting-leave'].includes(process.env.PART) || viewport.width === 1280)) {
        // One person asks for their projects in every round, and the relay takes 10 asks a minute.
        if (!first) await new Promise(r => setTimeout(r, 61_000));
        first = false;
        if (process.env.PART === 'waiting') { await waiting(name, type, viewport, { ...host, name: 'Hana Host' }, { ...visitor, name: 'Vera Visitor' }); continue; }
        if (process.env.PART === 'waiting-leave') {
          await waitingLeave(name, type, viewport, host, { ...visitor, name: 'Vera Visitor' });
          continue;
        }
        if (process.env.PART === 'leave') {
          await leaveAgain(name, type, viewport, { ...host, name: 'Hana Host' }, { ...visitor, name: 'Vera Visitor' });
          continue;
        }
        await landing(name, type, viewport, { ...host, name: 'Hana Host' }, guest);
        if (process.env.PART === 'landing') continue;
        await check(name, type, viewport, { ...host, name: 'Hana Host' }, { ...visitor, name: 'Vera Visitor' });
        await creator(name, type, viewport, { ...host, name: 'Hana Host' }, visitor);
        await waiting(name, type, viewport, { ...host, name: 'Hana Host' }, { ...visitor, name: 'Vera Visitor' });
      }
} catch (e) { console.error(e.stack); console.error(log.slice(-1500)); process.exitCode = 1; } finally {
  for (const c of children) { try { process.kill(-c.pid, 'SIGTERM'); } catch { /* already gone */ } }
  await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}
