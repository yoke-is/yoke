// npm run build:web && node dev/webInvite.check.mjs     the app built here, no network; CI runs this one
// node dev/webInvite.check.mjs --live                   after a deploy: the pages on yoke.is and app.yoke.is
// In Chromium and WebKit: app.yoke.is opens, and an invite followed from its page on yoke.is is
// still there after a sign-in that finished, one that didn't, and Back from the sign-in page.
// Even with --live only the pages and the relay's /api/health are fetched. The sign-in and every
// other relay call are answered here, so no account or project is needed or touched. The invite is
// made up, and the check fails if any request but the join answered here carries its key or secret.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { build } from 'esbuild';
import { chromium, webkit } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { noNetwork, webBuild } from './webBuild.mjs';

const args = process.argv.slice(2);
const live = args.includes('--live');
const unknown = args.filter(arg => arg !== '--live');
if (unknown.length) {
  console.error(`Unknown argument: ${unknown.join(' ')}. The only one is --live.`);
  process.exit(2);
}
const { relay, issuer } = WEB_ORIGINS.production;
const app = 'https://app.yoke.is';
const timeout = live ? 30_000 : 15_000;
const cors = { 'access-control-allow-origin': app, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const refusal = "This invite was already used, or isn't valid. Ask the owner for a new link.";

/** What answers the pages without --live: the built app through its worker, and the relay's copy of the invite page. */
async function builtHere() {
  const dist = webBuild();
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };
  const env = {
    RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'invite-client',
    ASSETS: { async fetch(request) {
      const file = resolve(dist, `.${decodeURIComponent(new URL(request.url).pathname)}`);
      if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
      try { return new Response(await readFile(file), { headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' } }); }
      catch { return new Response('Not found', { status: 404 }); }
    } },
  };
  const bundled = await build({ entryPoints: ['relay/src/join.ts'], bundle: true, write: false, format: 'esm' });
  const { joinResponse } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
  return async (route, url) => {
    const response = url.origin === app ? await worker.fetch(new Request(url), env)
      : url.pathname === '/api/health' ? Response.json({ service: 'yoke-relay', protocol: 2 }, { headers: cors })
      : await joinResponse(relay);
    return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  };
}
const proxy = live ? undefined : await noNetwork();
const fetchPage = live ? route => route.continue() : await builtHere();

/** A new browser profile that isn't a Mac's, and what its pages did. */
async function visitor(browser) {
  // Yoke for Mac isn't offered first on another system.
  const context = await browser.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', serviceWorkers: 'block' });
  const room = randomBytes(16).toString('hex'), key = randomBytes(32).toString('base64url'), secret = randomBytes(16).toString('hex');
  const seen = { joins: [], problems: [] };
  await context.routeWebSocket('**/*', (socket) => { seen.problems.push(`a socket to ${new URL(socket.url()).host}`); });
  await context.route('**/*', async (route) => {
    const request = route.request(), url = new URL(request.url()), where = url.origin + url.pathname;
    const redeem = url.origin === relay && url.pathname === `/api/rooms/${room}/redeem` && request.method() === 'POST';
    const sent = JSON.stringify([request.url(), request.headers(), request.postData()]);
    if (sent.includes(key) || (sent.includes(secret) && !redeem)) {
      seen.problems.push(`the invite's key or secret sent to ${where}`);
      return route.abort();
    }
    const page = url.origin === app || (url.origin === relay && (url.pathname.startsWith('/join/') || url.pathname === '/api/health'));
    if (page && request.method() === 'GET') return fetchPage(route, url);
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (redeem) {
      seen.joins.push(request.postDataJSON().invite);
      return route.fulfill({ status: 403, headers: cors, json: {} });
    }
    if (url.origin === relay && url.pathname === '/sign-in') return route.fulfill({ contentType: 'text/html', body: '<h1>Sign-in stand-in</h1>' });
    if (url.origin === relay && url.pathname === '/api/projects') return route.fulfill({ headers: cors, json: { projects: [], invites: [] } });
    if (url.origin === relay && url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, headers: cors, json: {} });
    if (url.origin === issuer && url.pathname === '/oauth/token') {
      const claims = Buffer.from(JSON.stringify({ sub: 'user_invite' })).toString('base64url');
      return route.fulfill({ headers: cors, json: { access_token: `a.${claims}.b`, refresh_token: 'invite-refresh', expires_in: 3600 } });
    }
    if (url.origin === issuer && url.pathname === '/oauth/userinfo') return route.fulfill({ headers: cors, json: { sub: 'user_invite', name: 'Sam Rivera' } });
    seen.problems.push(`a request to ${where}`);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(timeout);
  page.setDefaultNavigationTimeout(timeout);
  page.on('pageerror', error => seen.problems.push(`an error on the page: ${error.message}`));
  page.on('response', (response) => { if (response.url().startsWith(app) && response.status() >= 400) seen.problems.push(`${response.status()} for ${new URL(response.url()).pathname}`); });
  return { context, page, seen, room, key, secret };
}

async function opens({ page }) {
  await page.goto(app);
  await page.getByRole('button', { name: 'Sign up or log in', exact: true }).waitFor();
}

const presses = { Join: '.web-start-join form button[type=submit]', 'Sign up or log in': '.web-invited button' };

async function survives({ page, seen, room, key, secret }, press, how) {
  const box = page.getByLabel(/invite link/i);
  const holds = async (when) => {
    await box.waitFor().catch(() => assert.fail(`${when}: no Join form`));
    const link = await box.inputValue();
    assert.ok(link.includes(`/join/${room}`) && link.includes(key) && link.includes(secret), `${when}: the invite isn't in the box`);
  };
  await page.goto(`${relay}/join/${room}#k=${key}&i=${secret}&r=viewer`);
  await page.getByRole('link', { name: 'Open in browser' }).click();
  // The app shows the invite in its Join form, or goes to the sign-in by itself, as if Join was pressed.
  const signIn = page.getByRole('heading', { name: 'Sign-in stand-in' });
  await box.or(signIn).first().waitFor().catch(() => assert.fail('after Open in browser: no Join form and no sign-in'));
  const direct = await signIn.isVisible();
  if (!direct) {
    await holds('after Open in browser');
    await page.locator(presses[press]).click();
    await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click();
    await signIn.waitFor();
  }

  if (how === 'Back') {
    await page.goBack();
    return holds('after Back');
  }
  // Come back as Clerk would, with the state the app sent.
  const authorize = new URL(new URL(page.url()).searchParams.get('resume'));
  assert.equal(authorize.origin + authorize.pathname, `${issuer}/oauth/authorize`);
  assert.equal(authorize.searchParams.get('redirect_uri'), `${app}/oauth/callback`);
  const answer = how === 'finished' ? { code: 'invite-code' } : { error: 'access_denied' };
  await page.goto(`${app}/oauth/callback?${new URLSearchParams({ ...answer, state: authorize.searchParams.get('state') })}`);
  if (how === 'unfinished') {
    await page.getByText("Sign-in didn't finish.").waitFor();
    return holds("after a sign-in that didn't finish");
  }
  await page.locator('.app-bar').waitFor();
  if (press !== 'Join' && !direct) return holds('after signing in');
  // The join carries on by itself after the sign-in. The stand-in turns it down.
  await page.getByText(refusal).waitFor().catch(() => assert.fail("after signing in: the join didn't carry on"));
  assert.deepEqual(seen.joins, [secret], 'one join, with the invite');
}

const runs = [['app.yoke.is opens', opens]];
for (const press of Object.keys(presses)) for (const how of ['finished', 'unfinished', 'Back']) {
  runs.push([`invite, ${press}, ${how === 'Back' ? 'Back from sign-in' : `sign-in ${how}`}`, visit => survives(visit, press, how)]);
}

const failed = [];
await Promise.all([['Chromium', chromium], ['WebKit', webkit]].map(async ([name, engine]) => {
  const browser = await engine.launch({ headless: true, proxy });
  try {
    for (const [what, run] of runs) {
      const visit = await visitor(browser);
      try {
        await run(visit);
        assert.deepEqual(visit.seen.problems, []);
        console.log(`ok   ${name}: ${what}`);
      } catch (error) {
        const also = visit.seen.problems.filter(problem => !error.message.includes(problem));
        const shown = text => stripVTControlCharacters(text).replaceAll(visit.key, '[key]').replaceAll(visit.secret, '[secret]');
        console.log(`FAILED ${name}: ${what}\n     ${shown([error.message.trim(), ...also].join('\n')).replaceAll('\n', '\n     ')}`);
        // Its stack alone: an assert's own fields would print the key and the secret.
        failed.push(Object.assign(new Error(), { stack: shown(error.stack) }));
      } finally {
        await visit.context.close();
      }
    }
  } finally { await browser.close(); }
}));
const total = runs.length * 2;
console.log(`${total - failed.length} of ${total} passed on ${live ? 'the live app.yoke.is' : 'the app built here'}.`);
if (failed.length) throw failed[0];
