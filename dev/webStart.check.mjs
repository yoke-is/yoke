// The web app's start page: Create project and Join project, and each path to its end (the Mac
// download, a project made on a stand-in project server, the invite box, sign-in), and the question
// for a name an account doesn't have, in Chromium and WebKit at desktop and phone width.
//   npm run build:web && node dev/webStart.check.mjs [OUT_DIR]
// It serves dist-web through the web worker, as app.yoke.is does. Every request to the relay and the
// sign-in service is answered here; nothing reaches the network.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { collectErrors, webBuild } from './webBuild.mjs';

const out = process.argv[2];
const dist = webBuild();
const asset = async (request) => {
  const file = resolve(dist, `.${decodeURIComponent(new URL(request.url ?? request).pathname)}`);
  if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
  const body = await readFile(file).catch(() => null);
  const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[extname(file)];
  return body ? new Response(body, { headers: { 'content-type': type ?? 'application/octet-stream' } }) : new Response('Not found', { status: 404 });
};
const { relay, issuer } = WEB_ORIGINS.production;
const env = { RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'public-check-client', ASSETS: { fetch: asset } };
const server = createServer(async (input, output) => {
  const response = await worker.fetch(new Request(new URL(input.url, 'http://127.0.0.1'), { method: input.method }), env);
  output.writeHead(response.status, Object.fromEntries(response.headers));
  output.end(Buffer.from(await response.arrayBuffer()));
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = `${b64({ alg: 'none' })}.${b64({ sub: 'user_check', exp: Math.floor(Date.now() / 1000) + 3600 })}.x`;
const ROOM = 'c'.repeat(32);
const cors = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE' };

/** A stand-in for the relay and the sign-in service. `made` records what the page asked to make.
 *  `nameless`: the account has no name, and Hana's Garden is one it is in already (`in: true`), or
 *  has an invite to, by email or through `domain`. As the relay does, a join that `asks_name` is
 *  refused until the account has a name, and one that doesn't is let in without. With `theirs`, they
 *  made a project of that name, which someone else is in too. */
async function standIn(page, signedIn, nameless) {
  const made = [];
  const theirs = nameless?.theirs;
  let named = theirs ?? null;
  let account = nameless ? '' : 'Sam Rivera';
  let isIn = !!nameless?.in;
  const garden = { project: ROOM, name: 'Garden', role: 'collaborator', host: 'Hana' };
  if (signedIn) await page.addInitScript(() => sessionStorage.setItem('yoke.refresh', 'check-refresh'));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
  await page.route(`${issuer}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === '/oauth/token') return route.fulfill({ headers: cors, json: { access_token: jwt, expires_in: 3600, refresh_token: 'check-refresh' } });
    if (url.pathname === '/oauth/userinfo') return route.fulfill({ headers: cors, json: { ...(account && { name: account }), email: 'sam@example.com' } });
    return route.fulfill({ status: 404, headers: cors, json: {} });
  });
  await page.route(`${relay}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const send = (json, status = 200) => route.fulfill({ status, headers: cors, json });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === '/sign-in') return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Sign in</title><h1>Sign in stand-in</h1>' });
    const body = req.postData() ? JSON.parse(req.postData()) : {};
    // A write's request id is random, so it goes in the record as whether it came, and its shape.
    const { id, ...rest } = body;
    const idNote = id === undefined ? '' : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? ' +id' : ` bad-id:${JSON.stringify(id)}`;
    if (req.method() !== 'GET') made.push(`${req.method()} ${url.pathname}${idNote} ${JSON.stringify(rest)}`);
    if (url.pathname === '/api/orgs/own') return send({ org: 'org_check', name: 'Sam Rivera' });
    if (url.pathname === '/api/rooms') return send({ room: ROOM, org: 'org_check', kind: 'project' }, 201);
    if (url.pathname === '/api/account' && req.method() === 'PATCH') { account = body.name; return send({ name: account }); }
    if (nameless && !theirs) {
      if (url.pathname === '/api/projects') return send({ projects: isIn ? [{ ...garden, admitted: true }] : [], invites: isIn ? [] : [{ ...garden, ...(nameless.domain && { domain: nameless.domain }) }] });
      if (url.pathname === `/api/projects/${ROOM}/join`) {
        if (!account && body.asks_name === true) return send({ error: 'name_needed' }, 409);
        isIn = true;
        return send({ role: garden.role, admitted: true }, 201);
      }
      if (url.pathname === `/api/projects/${ROOM}/members`) return send({ seq: 2, host: 'user_hana', members: [{ id: 'user_hana', name: 'Hana', role: 'owner', admitted: true }, { id: 'user_check', name: account, role: garden.role, admitted: true }] });
    }
    if (url.pathname === '/api/projects') return send({ projects: named ? [{ project: ROOM, name: named, role: 'owner', admitted: true, host: 'Sam Rivera' }] : [], invites: [] });
    const p = `/api/projects/${ROOM}`;
    if (url.pathname === `${p}/import`) return send({ tasks: 0, comments: 0, memories: 0, import: 'run-check' });
    if (url.pathname === `${p}/import/finish`) return send({ tasks: 0, comments: 0, memories: 0, seq: 1 });
    if (url.pathname === `${p}/name`) { named = body.name; return send({ seq: 2 }); }
    if (url.pathname === `${p}/channels`) return send({ seq: 2, channels: [{ id: 'general', name: 'General', agents: null, people: null }] });
    if (url.pathname === `${p}/tasks`) return send({ seq: 2, tasks: [] });
    if (url.pathname === `${p}/members`) return send({ seq: 2, host: 'user_check', members: [{ id: 'user_check', name: 'Sam Rivera', role: 'owner', admitted: true }, ...(theirs ? [{ id: 'user_other', name: '', role: 'owner', admitted: true }] : [])] });
    if (url.pathname === `${p}/requests`) return send({ seq: 2, requests: [] });
    if (url.pathname === `${p}/leases`) return send({ seq: 2, leases: [] });
    if (url.pathname.startsWith(p)) return send({ seq: 2, messages: [], events: [] });
    return send({ error: 'unknown' }, 404);
  });
  // The project's socket says hello as the relay does, so the project shows as reached.
  await page.routeWebSocket(/.*/, (ws) => ws.onMessage((m) => {
    if (JSON.parse(String(m)).type === 'auth') { ws.send(JSON.stringify({ type: 'hello', role: 'owner', admitted: true })); ws.send(JSON.stringify({ type: 'live', seq: 2 })); }
  }));
  return { made, name: () => named };
}

const choices = (page) => page.locator('.web-choice strong').allTextContents();
const press = (page, label) => page.locator('.web-welcome button', { hasText: label }).first().click();
const shot = (page, name) => out ? page.screenshot({ path: `${out}/web-start-${name}.png`, fullPage: true }) : null;

for (const [engineName, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const [width, viewport, phone] of [['desktop', { width: 1280, height: 800 }, false], ['phone', { width: 390, height: 844 }, true]]) {
      const where = `${engineName} ${width}`;
      const fresh = async (signedIn = false, nameless) => {
        const context = await browser.newContext({ viewport, isMobile: phone && engineName === 'chromium', hasTouch: phone, deviceScaleFactor: 2 });
        const page = await context.newPage();
        const errors = [];
        collectErrors(page, errors);
        const relayed = await standIn(page, signedIn, nameless);
        await page.goto(`${origin}/`);
        await page.locator('.web-welcome').waitFor();
        return { page, context, errors, ...relayed };
      };

      // Signed out: the two choices, then Create down to the Mac download and to sign-in.
      {
        const { page, context, errors } = await fresh();
        assert.deepEqual(await choices(page), ['Create project', 'Join project'], `${where}: first screen`);
        assert.equal(await page.locator('textarea[name=link]').count(), 0, `${where}: no invite box before Join`);
        await shot(page, `${engineName}-${width}-choose`);
        await press(page, 'Create project');
        assert.deepEqual(await choices(page), ['On my Mac', 'Hosted'], `${where}: Create asks where`);
        await shot(page, `${engineName}-${width}-create`);
        await press(page, 'On my Mac');
        const download = page.locator('.web-start-mac a', { hasText: 'Download Yoke for Mac' });
        assert.equal(await download.getAttribute('href'), 'https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg', `${where}: Mac ends at the download`);
        await shot(page, `${engineName}-${width}-mac`);
        await press(page, 'Back');
        await press(page, 'Hosted');
        assert.deepEqual(await choices(page), ['On yoke.is', 'On my own Yoke server'], `${where}: Hosted asks which server`);
        await shot(page, `${engineName}-${width}-hosted`);
        await press(page, 'On my own Yoke server');
        assert.match(await page.locator('.web-start-own').innerText(), /Make one on your own Yoke server from Yoke for Mac/, `${where}: own server`);
        await press(page, 'Back');
        await press(page, 'On yoke.is');
        await shot(page, `${engineName}-${width}-yoke-signed-out`);
        await press(page, 'Sign up or log in');
        const step = page.locator('.dialog.signin');
        assert.match(await step.innerText(), /Make a project on yoke\.is/, `${where}: the sign-in step says what it is for`);
        await shot(page, `${engineName}-${width}-sign-in-step`);
        assert.ok(Number(await page.evaluate(() => sessionStorage.getItem('yoke.web.createAfterSignIn'))) > 0, `${where}: Create is remembered through sign-in`);
        await Promise.all([page.waitForURL(`${relay}/sign-in**`), step.getByRole('button', { name: 'Sign up' }).click()]);
        const resume = new URL(new URL(page.url()).searchParams.get('resume'));
        assert.equal(`${resume.origin}${resume.pathname}`, `${issuer}/oauth/authorize`, `${where}: Create's sign-up goes to sign-in`);
        assert.deepEqual(errors, [], `${where}: page errors`);
        await context.close();
      }

      // Signed out: Join offers the invite box and sign-in.
      {
        const { page, context, errors } = await fresh();
        await press(page, 'Join project');
        assert.equal(await page.locator('textarea[name=link]').count(), 1, `${where}: Join has the invite box`);
        assert.match(await page.locator('.web-invited').innerText(), /Sign up or log in with the address you were invited at/, `${where}: invited by email`);
        await shot(page, `${engineName}-${width}-join`);
        // Back sits under the two cards, starting where they start, not at the page's left edge.
        const lefts = await page.locator('.web-start-join').evaluate((step) => [...step.querySelectorAll(':scope > .add-form, :scope > .web-back')].map((el) => Math.round(el.getBoundingClientRect().left)));
        assert.equal(lefts.length, 3, `${where}: Join has two cards and Back`);
        assert.equal(new Set(lefts).size, 1, `${where}: Join's cards and Back start at ${lefts.join(', ')}px`);
        await page.locator('.web-invited button', { hasText: 'Sign up or log in' }).click();
        await Promise.all([page.waitForURL(`${relay}/sign-in**`), page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click()]);
        assert.deepEqual(errors, [], `${where}: page errors`);
        await context.close();
      }

      // Signed in: make a project on the stand-in server, and land in it.
      {
        const { page, context, errors, made, name } = await fresh(true);
        await page.locator('.web-no-projects').waitFor();
        await press(page, 'Create project');
        await press(page, 'Hosted');
        await press(page, 'On yoke.is');
        await page.locator('input[name=project-name]').fill('Garden plans');
        await shot(page, `${engineName}-${width}-yoke-name`);
        await page.locator('button.web-make').click();
        await page.locator('.web-welcome').waitFor({ state: 'detached', timeout: 15000 });
        assert.deepEqual(made, [
          'POST /api/orgs/own {}',
          'POST /api/rooms {"org":"org_check","kind":"project"}',
          `POST /api/projects/${ROOM}/import +id {"first":true}`,
          `POST /api/projects/${ROOM}/import/finish +id {"import":"run-check","tasks":0,"comments":0,"memories":0}`,
          `PATCH /api/projects/${ROOM}/name +id {"name":"Garden plans"}`,
        ], `${where}: what was made`);
        assert.equal(name(), 'Garden plans', `${where}: the name the server got`);
        await page.getByText('Garden plans').first().waitFor({ timeout: 10000 });
        // Unreached, the page says so within a few seconds; give it that long.
        await page.waitForTimeout(4000);
        assert.equal(await page.getByText("Can't reach the project right now").count(), 0, `${where}: the made project is reached`);
        await shot(page, `${engineName}-${width}-made`);
        assert.deepEqual(errors, [], `${where}: page errors`);
        await context.close();
      }

      // An account with no name: asked before an invite by email or through a domain lets it in.
      for (const [how, nameless] of [['email', {}], ['domain', { domain: 'example.com' }]]) {
        const { page, context, errors, made } = await fresh(true, nameless);
        const at = `${where}, ${how} invite`;
        const join = page.locator('.web-invites').getByRole('button', { name: 'Join Garden' });
        const dialog = page.locator('dialog.join-name');
        const joining = `POST /api/projects/${ROOM}/join +id ${JSON.stringify({ asks_name: true, ...nameless })}`;
        await join.click();
        await dialog.getByRole('heading', { name: 'Add your name to join' }).waitFor();
        await shot(page, `${engineName}-${width}-name-${how}`);
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await dialog.waitFor({ state: 'detached' });
        assert.deepEqual(made, [joining], `${at}: closing the question joins nothing`);
        await join.click();
        await dialog.locator('input[name=name]').fill('Sam Rivera');
        await dialog.getByRole('button', { name: 'Save and join' }).click();
        await page.locator('.web-welcome').waitFor({ state: 'detached' });
        assert.deepEqual(made.slice(1, 4), [joining, 'PATCH /api/account {"name":"Sam Rivera"}', joining], `${at}: the same join, once named`);
        await page.getByText('Garden').first().waitFor();
        await page.waitForTimeout(1000);
        assert.equal(await dialog.count(), 0, `${at}: asked once`);
        assert.deepEqual(errors, [], `${at}: page errors`);
        await context.close();
      }

      // Someone already in with no name keeps their project, and is asked each time they open it.
      {
        const { page, context, errors, made } = await fresh(false, { in: true });
        // Through the sign-in itself, which a reload keeps.
        await press(page, 'Join project');
        await page.locator('.web-invited button', { hasText: 'Sign up or log in' }).click();
        await Promise.all([page.waitForURL(`${relay}/sign-in**`), page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click()]);
        const state = new URL(new URL(page.url()).searchParams.get('resume')).searchParams.get('state');
        await page.goto(`${origin}/oauth/callback?${new URLSearchParams({ code: 'check-code', state })}`);
        const dialog = page.locator('dialog.join-name');
        const at = `${where}, already in`;
        for (const when of ['first open', 'opened again']) {
          await dialog.getByRole('heading', { name: 'Add your name', exact: true }).waitFor().catch(() => assert.fail(`${at}: not asked, ${when}`));
          if (when === 'first open') await shot(page, `${engineName}-${width}-name-member`);
          await dialog.getByRole('button', { name: 'Not now' }).click();
          await dialog.waitFor({ state: 'detached' });
          await page.getByText('Garden').first().waitFor();
          await page.waitForTimeout(1000);
          assert.equal(await dialog.count(), 0, `${at}: asked once, ${when}`);
          if (when === 'first open') await page.reload();
        }
        assert.ok(!made.some((m) => m.includes('/join') || m.includes('/api/account')), `${at}: Not now changes nothing`);
        assert.deepEqual(errors, [], `${at}: page errors`);
        await context.close();
      }

      // A join saved by an earlier visit needs a name: it stops, and its unused invite is in the Join form.
      {
        const { page, context, errors, made } = await fresh(true);
        const at = `${where}, saved join`;
        await page.route(`${relay}/api/rooms/${ROOM}/redeem`, (route) => {
          if (route.request().method() === 'OPTIONS') return route.fallback();
          made.push('redeem');
          return route.fulfill({ status: 409, headers: cors, json: { error: 'name_needed' } });
        });
        await page.routeWebSocket(new RegExp(`/api/rooms/${ROOM}/ws`), (ws) => ws.onMessage(() => ws.close({ code: 4003, reason: 'not_member' })));
        const link = await page.evaluate(async ({ room, relay }) => {
          sessionStorage.setItem('yoke.sub', 'user_check');
          const db = await new Promise((done, fail) => { const r = indexedDB.open('yoke-web'); r.onsuccess = () => done(r.result); r.onerror = () => fail(r.error); });
          const key = btoa(String.fromCharCode(...new Uint8Array(32))).replace(/=+$/, '');
          const tx = db.transaction(['browser', 'rooms'], 'readwrite');
          tx.objectStore('browser').put({ sub: 'user_check', name: 'Sam', signedIn: true }, 'person');
          tx.objectStore('rooms').put({ room, relay, key, name: 'Sam', secret: 'one-use', join_id: 'saved-join' });
          await new Promise((done, fail) => { tx.oncomplete = done; tx.onerror = () => fail(tx.error); });
          db.close();
          return `${relay}/join/${room}#k=${key}&i=one-use`;
        }, { room: ROOM, relay });
        await page.reload();
        const box = page.locator('.web-start-join textarea[name=link]');
        await box.waitFor();
        await page.waitForTimeout(1500);
        assert.equal(await box.inputValue(), link, `${at}: the unused invite is in the form`);
        assert.equal(await page.locator('.web-start-join .error').textContent(), 'Add your name to your account before you join: people in the project see it.', at);
        await shot(page, `${engineName}-${width}-name-saved`);
        assert.deepEqual(made, ['redeem'], `${at}: tried once, not again by itself`);
        assert.deepEqual(errors, [], `${at}: page errors`);
        await context.close();
      }

      // Someone with no name signs in partway through Create, in a project with others already: they are
      // asked for a name once that project is on screen, not over the form.
      {
        const { page, context, errors } = await fresh(false, { theirs: 'Garden plans' });
        await page.evaluate(() => {
          sessionStorage.setItem('yoke.pkce', JSON.stringify({ state: 'check', verifier: 'v'.repeat(43) }));
          sessionStorage.setItem('yoke.web.createAfterSignIn', String(Date.now()));
        });
        await page.goto(`${origin}/oauth/callback?code=code&state=check`);
        await page.locator('.web-start-yoke').waitFor();
        await page.waitForTimeout(500);
        await shot(page, `${engineName}-${width}-create-signed-in`);
        const asked = page.locator('dialog.join-name');
        assert.equal(await asked.count(), 0, `${where}: no question over Create`);
        await page.reload();
        await asked.waitFor();
        assert.deepEqual(errors, [], `${where}: page errors`);
        await context.close();
      }
      console.log(`ok: ${where}`);
    }
  } finally {
    await browser.close();
  }
}
server.close();
console.log('ok: the start page reaches the download, a made project, the invite box and sign-in, and asks an account with no name for one, in Chromium and WebKit at desktop and phone width');
