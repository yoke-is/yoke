// npm run build:web && node dev/webArrival.check.mjs [evidence/web/arrival]
// Arriving at app.yoke.is signed in on yoke.is, in Chromium and WebKit: the built web app and the
// relay's real sign-in page on their production addresses, with Clerk stood in for and every
// request answered here.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { build } from 'esbuild';
import { chromium, webkit } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { collectErrors, noNetwork, webBuild } from './webBuild.mjs';

const dist = webBuild(), proxy = await noNetwork();
const out = process.argv[2] ?? 'evidence/web/arrival';
const { relay, issuer } = WEB_ORIGINS.production;
const app = 'https://app.yoke.is';
const github = 'https://github.com/login/oauth/authorize';
const person = { sub: 'user_arrival', name: 'Sam Rivera' };
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };

const env = {
  RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'arrival-client',
  ASSETS: { async fetch(request) {
    const file = resolve(dist, `.${decodeURIComponent(new URL(request.url).pathname)}`);
    if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
    try { return new Response(await readFile(file), { headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' } }); }
    catch { return new Response('Not found', { status: 404 }); }
  } },
};

const bundled = await build({ entryPoints: ['relay/src/sign-in.ts'], bundle: true, write: false, format: 'esm', loader: { '.html': 'text', '.svg': 'text', '.js': 'text' } });
const { signInPage } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const publishable = `pk_live_${Buffer.from(`${new URL(issuer).hostname}$`).toString('base64').replace(/=+$/, '')}`;

const clerk = `window.Clerk = {
  async load() {}, session: { id: 'sess_arrival' }, organization: { id: 'org_arrival' },
  user: { firstName: 'Sam' },
  async redirectWithAuth(url) { location.href = url; },
};`;

/** Nobody signed in, with GitHub on. The first trip there is refused; the next brings no email address. */
const clerkWithGithub = trips => `window.Clerk = {
  async load() {}, buildUrlWithAuth: url => url,
  __internal_environment: { userSettings: { social: { oauth_github: { enabled: true } } } },
  client: {
    signIn: {
      firstFactorVerification: ${JSON.stringify([null, { error: { code: 'oauth_access_denied' } }, { status: 'transferable' }][trips])},
      async create({ redirectUrl }) { return { firstFactorVerification: { externalVerificationRedirectURL: '${github}?back=' + encodeURIComponent(redirectUrl) } }; },
    },
    signUp: { async create() { return { status: 'missing_requirements', missingFields: ['email_address'] }; } },
  },
};`;

/** A browser profile whose yoke.is sign-in is `uat` old (0 is signed out, null never visited). */
async function profile(browser, viewport, uat, { refuse = false, projects = [], invites = [], decline = false, listed = 200, redeem = null, down = false, nobody = false, withGithub = false } = {}) {
  const context = await browser.newContext({ viewport });
  if (uat !== null) await context.addCookies([{ name: '__client_uat', value: String(uat), domain: '.yoke.is', path: '/', secure: true, sameSite: 'Lax' }]);
  const seen = { signIn: 0, authorize: 0, token: 0, unexpected: [], errors: [], sent: [], redeem: [], github: 0, staying: false, decline };
  const cors = { 'access-control-allow-origin': app, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  const send = async (route, response) => route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  await context.route('**/*', async (route) => {
    const request = route.request(), url = new URL(request.url());
    seen.sent.push(JSON.stringify([request.url(), request.headers(), request.postData()]));
    if (url.origin === app) return send(route, await worker.fetch(new Request(url, { method: request.method() }), env));
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.origin === relay && url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<a href="${app}/">Open Yoke</a>` });
    if (url.origin === relay && url.pathname === '/sign-in') {
      seen.signIn++;
      return send(route, signInPage({ CLERK_ISSUER: issuer, CLERK_AUDIENCE: 'arrival-client', CLERK_PUBLISHABLE_KEY: publishable }, { search: url.search, home: `${app}/`, webHome: true }));
    }
    if (url.origin === relay && url.pathname === '/auth-logo.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    if (url.origin === relay && url.pathname === '/api/projects') return route.fulfill({ status: listed, headers: cors, json: { projects, invites } });
    if (redeem && url.origin === relay && url.pathname === `/api/rooms/${'a'.repeat(32)}/redeem`) {
      seen.redeem.push(JSON.parse(request.postData()).invite);
      const answer = Array.isArray(redeem) ? redeem[seen.redeem.length - 1] : redeem;
      if (answer === 'fails') return down ? route.abort() : route.fulfill({ status: 503, headers: cors, json: {} });
      return answer === 'ok'
        ? route.fulfill({ headers: cors, json: { member: 'arrival-member', name: person.name, role: 'viewer', admitted: false } })
        : route.fulfill({ status: 403, headers: cors, json: { error: 'invite_used_or_unknown' } });
    }
    if (url.origin === relay && url.pathname === '/api/health') return route.fulfill({ headers: cors, json: { protocol: 2 } });
    if (url.origin === issuer && url.pathname.startsWith('/npm/')) return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, contentType: 'text/javascript', body: withGithub ? clerkWithGithub(seen.github) : nobody ? clerk.replace(/user: \{[^}]*\},/, '') : clerk });
    if (withGithub && url.origin + url.pathname === github) {
      if (seen.staying) return route.fulfill({ status: 204 });
      seen.github++;
      return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(url.searchParams.get('back'))})</script>` });
    }
    if (url.origin === issuer && url.pathname === '/oauth/authorize') {
      seen.authorize++;
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('state', url.searchParams.get('state'));
      back.searchParams.set(...(refuse ? ['error', 'access_denied'] : ['code', 'arrival-code']));
      // A page, since a fulfilled redirect would leave this interception for the real site.
      return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(back.href)})</script>` });
    }
    if (url.origin === issuer && url.pathname === '/oauth/token') {
      seen.token++;
      const claims = Buffer.from(JSON.stringify({ sub: person.sub })).toString('base64url');
      return route.fulfill({ headers: cors, json: { access_token: `a.${claims}.b`, refresh_token: 'arrival-refresh', expires_in: 3600 } });
    }
    if (url.origin === issuer && url.pathname === '/oauth/token/revoke') return route.fulfill({ headers: cors, json: {} });
    if (url.origin === issuer && url.pathname === '/oauth/userinfo') return route.fulfill({ headers: cors, json: person });
    seen.unexpected.push(url.origin + url.pathname);
    return route.abort();
  });
  if (redeem) await context.routeWebSocket(`${relay.replace(/^http/, 'ws')}/api/rooms/${'a'.repeat(32)}/ws`, socket => socket.onMessage(message => {
    if (JSON.parse(String(message)).type !== 'auth') return;
    // As the relay does, someone it never took in is turned away.
    if (redeem !== 'ok' && ![redeem].flat().slice(0, seen.redeem.length).includes('ok')) return void socket.close({ code: 4001, reason: 'unauthorized' });
    socket.send(JSON.stringify({ type: 'hello', member: 'arrival-member', host: 'arrival-host', admitted: false, access: 'viewer' }));
  }));
  const open = async () => {
    const page = await context.newPage();
    collectErrors(page, seen.errors);
    page.on('console', message => seen.sent.push(message.text()));
    page.on('dialog', dialog => void (seen.decline ? dialog.dismiss() : dialog.accept()));
    // WebKit on Linux reports a request that leaving the page cuts short as an access-control error,
    // so a page goes elsewhere once it is quiet. One whose request a case holds back is left as it is.
    const goto = page.goto.bind(page);
    page.goto = async (...to) => {
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
      return goto(...to);
    };
    return page;
  };
  const done = async () => {
    for (const page of context.pages()) await page.waitForLoadState('networkidle');
    // A browser says this when a resize is told a frame late, which a busy machine brings on by itself.
    assert.deepEqual(seen.errors.filter(error => error !== 'ResizeObserver loop completed with undelivered notifications.'), []);
    assert.deepEqual(seen.unexpected, []);
    await context.close();
  };
  return { open, seen, done, context };
}

// WebKit on Linux reports a request that leaving the page cuts short as an access-control error.
const settled = page => page.waitForLoadState('networkidle');
// Signed in, the page is the app's own window, whose bar the signed-out page has none of.
const signedIn = page => page.locator('.app-bar').waitFor({ timeout: 15_000 });
/** Opens the sidebar, which a phone keeps behind the bar's Projects button. */
const openSidebar = async page => { if (page.viewportSize().width < 720) await page.getByRole('button', { name: 'Projects', exact: true }).click(); };
const signOut = async page => {
  await openSidebar(page);
  await page.locator('.account button.account-row').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
};
const signedOut = page => page.getByRole('button', { name: 'Sign up or log in', exact: true }).waitFor({ timeout: 15_000 });
/** Someone else, Margo, has a project in this browser: signing in as Sam asks to remove it. */
const margosProjects = page => page.evaluate(() => new Promise((resolve, reject) => {
  const opened = indexedDB.open('yoke-web', 1);
  opened.onerror = () => reject(opened.error);
  opened.onsuccess = () => {
    const tx = opened.result.transaction(['browser', 'rooms'], 'readwrite');
    tx.objectStore('browser').put({ sub: 'user_margo', name: 'Margo', signedIn: false }, 'person');
    tx.objectStore('rooms').put({ room: 'b'.repeat(32), relay: 'https://yoke.is', key: 'k', name: 'Garden', member: 'm' });
    tx.oncomplete = () => { opened.result.close(); resolve(); };
  };
}));
/** Where an element is. A redraw replaces it, and one asked about just then has no box, so ask again. */
const boxOf = async (locator) => {
  for (let i = 0; i < 50; i++) {
    const box = await locator.boundingBox();
    if (box) return box;
    await new Promise(r => setTimeout(r, 100));
  }
  return assert.fail('the element never stayed on the page');
};
const pressContinue = page => page.getByRole('button', { name: 'Continue', exact: true }).click({ timeout: 15_000 });

async function check(name, browser, viewport) {
  const size = `${viewport.width}x${viewport.height}`;
  {
    // Signing in on yoke.is lands on the app, which needs no second press.
    const { open, seen, done } = await profile(browser, viewport, 1797500000);
    const page = await open();
    await page.goto(`${relay}/sign-in`);
    await pressContinue(page);
    await signedIn(page);
    assert.deepEqual([seen.signIn, seen.authorize, seen.token], [2, 1, 1], 'one sign-in, started once');
    const note = page.locator('.web-no-projects');
    await note.waitFor();
    assert.match(await note.innerText(), /signed in as Sam Rivera/i);
    assert.match(await note.innerText(), /Coming: see and use the projects on your Mac right here\./);
    const box = await boxOf(note);
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, 'the explanation fits the window');
    await page.screenshot({ path: `${out}/${name}-${size}-signed-in-no-projects.png` });
    await settled(page);
    await page.reload();
    await signedIn(page);
    assert.equal(seen.authorize, 1, 'a reload keeps the sign-in');

    // Signing out stays signed out, here and in a new tab.
    await settled(page);
    await signOut(page);
    await signedOut(page);
    const later = await open();
    await later.goto(app);
    await signedOut(later);
    assert.equal(seen.signIn, 2, 'signing out never starts a sign-in');
    await done();
  }
  {
    // The site's Open Yoke link, then Back out of the sign-in page: the app waits to be asked.
    const { open, seen, done } = await profile(browser, viewport, 1797500000);
    const page = await open();
    await page.goto(relay);
    await page.getByRole('link', { name: 'Open Yoke' }).click();
    await page.getByRole('heading', { name: 'Continue as Sam' }).waitFor();
    await page.goto(app);
    await signedOut(page);
    assert.equal(seen.signIn, 1);
    const other = await open();
    await other.goto(app);
    await pressContinue(other);
    await signedIn(other);
    await done();
  }
  {
    // Someone whose only project is still on their Mac lands on it, in the app's own layout, told when it opens here.
    const kept = { project: 'b'.repeat(32), name: null, role: 'owner', admitted: true, host: 'Sam Rivera', onServer: false };
    const { open, done } = await profile(browser, viewport, 1797500000, { projects: [kept] });
    const page = await open();
    await page.goto(app);
    await pressContinue(page);
    await signedIn(page);
    const says = page.locator('main').getByText("This project is still on Sam Rivera's Mac. It opens fully here once it moves to Yoke's server.");
    await says.waitFor();
    assert.equal(await page.locator('.web-welcome').count(), 0, 'no start page when something is listed');
    const box = await boxOf(says);
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, 'the line fits the window');
    await page.screenshot({ path: `${out}/${name}-${size}-signed-in-mac-project.png` });
    await openSidebar(page);
    await page.locator('nav.side .project-switch').getByText("Project on Sam Rivera's Mac").waitFor();
    await done();
  }
  {
    // A list that couldn't be read says so in the page and the sidebar, and never that there are none.
    const { open, done } = await profile(browser, viewport, 1797500000, { listed: 503 });
    const page = await open();
    await page.goto(app);
    await pressContinue(page);
    await signedIn(page);
    await page.locator('main').getByText("Couldn't load your projects").waitFor({ timeout: 20_000 });
    await openSidebar(page);
    await page.locator('nav.side .project-switch').getByText("Couldn't load your projects").waitFor();
    assert.equal(await page.getByText('No projects yet').count(), 0);
    await done();
  }
  {
    // A project open to the person's email domain is offered with Join, saying which domain lets them in.
    const open_ = { project: 'c'.repeat(32), name: 'Garden', role: 'collaborator', host: 'Hana Ito', domain: 'acme.example' };
    const { open, done } = await profile(browser, viewport, 1797500000, { invites: [open_] });
    const page = await open();
    await page.goto(app);
    await pressContinue(page);
    await signedIn(page);
    const offer = page.locator('.web-invites');
    await offer.waitFor();
    assert.match(await offer.innerText(), /Hana Ito opened Garden to everyone at acme\.example\. Join as a Collaborator\./);
    await offer.getByRole('button', { name: 'Join Garden' }).waitFor();
    const box = await boxOf(offer);
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, 'the offer fits the window');
    await page.screenshot({ path: `${out}/${name}-${size}-signed-in-domain-offer.png` });
    await done();
  }
  {
    // A refused sign-in says so and doesn't go round again, even after a reload.
    const { open, seen, done } = await profile(browser, viewport, 1797500000, { refuse: true });
    const page = await open();
    await page.goto(app);
    await pressContinue(page);
    await page.getByRole('alert').getByText("Sign-in didn't finish. Try signing in again.").waitFor();
    await settled(page);
    await page.reload();
    await signedOut(page);
    assert.deepEqual([seen.signIn, seen.authorize], [1, 1], 'no loop');
    await done();
  }
  for (const uat of [null, 0]) {
    const { open, seen, done } = await profile(browser, viewport, uat);
    const page = await open();
    await page.goto(app);
    await signedOut(page);
    assert.equal(await page.locator('.web-no-projects').count(), 0);
    assert.equal(seen.signIn, 0, 'nobody signed in on yoke.is, so nothing starts');
    await done();
  }
  {
    // An invite's address goes straight on: to sign-in when signed out, then into the project. A
    // link that fails, or that the person came back to, waits in the Join form. Its key stays in
    // this browser, and its secret goes only to the relay's redeem.
    const key = randomBytes(32).toString('base64url'), secret = randomBytes(16).toString('hex');
    const invite = `${app}/join/${'a'.repeat(32)}#k=${key}&i=${secret}&relay=${relay}&r=viewer&n=${encodeURIComponent("Dana's Garden")}`;
    const box = page => page.getByLabel(/invite link/i);
    const holds = async (page, when) => {
      await box(page).waitFor({ timeout: 15_000 }).catch(() => assert.fail(`${when}: no Join form`));
      const value = await box(page).inputValue();
      assert.ok(value.includes('a'.repeat(32) + '#') && value.includes(key) && value.includes(secret), `${when}: the link is in the box`);
      assert.ok(!page.url().includes(key) && !page.url().includes(secret), `${when}: the address bar has no secret`);
      const bounds = await boxOf(box(page));
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width, `${when}: the box fits the window`);
    };
    // A picture may be shared, so it never shows a key or a secret, not even a made-up one.
    const shot = async (page, file) => {
      await box(page).evaluate((el) => { el.dataset.link = el.value; el.value = el.value.replace(/([#&][ki]=)[^&]*/g, '$1hidden'); });
      await page.screenshot({ path: `${out}/${name}-${size}-${file}.png` });
      await box(page).evaluate((el) => { el.value = el.dataset.link; delete el.dataset.link; });
    };
    // The link reaches the box a moment after the page is drawn, so give it that long to show.
    const empty = async (page, when) => {
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(1000);
      assert.equal(await box(page).count(), 0, when);
    };
    const kept = (seen, when) => assert.ok(!seen.sent.some(text => text.includes(key) || text.includes(secret)), `${when}: the secret left the page`);
    /** The link typed into the box at the app's own address. */
    const paste = async (page, link = invite) => {
      await page.goto(app);
      await page.getByRole('button', { name: /^Join project/ }).click();
      await box(page).fill(link);
    };
    const invited = page => page.locator('.invited');
    const fits = async (page, what, when) => {
      const bounds = await boxOf(what);
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= viewport.width, `${when}: it fits the window`);
    };
    for (const uat of [null, 1797500000]) {
      const when = `invite opened, yoke.is sign-in ${uat}`;
      const { open, seen, done } = await profile(browser, viewport, uat, { redeem: 'ok' });
      const page = await open();
      await page.goto(invite);
      await page.getByRole('heading', { name: 'Continue as Sam' }).waitFor({ timeout: 15_000 });
      assert.equal(await invited(page).innerText(), "You're invited to Dana's Garden. Continue to join it with this account.");
      await fits(page, invited(page), when);
      await page.screenshot({ path: `${out}/${name}-${size}-invite-sign-in.png` });
      assert.equal(seen.redeem.length, 0, `${when}: nothing joined before the sign-in`);
      await pressContinue(page);
      const opened = () => page.locator('main.chat').getByText('Waiting to be let in').waitFor({ timeout: 15_000 });
      await opened();
      assert.equal(await box(page).count(), 0, `${when}: no form`);
      assert.deepEqual(seen.redeem, [secret], `${when}: joined once`);
      await page.screenshot({ path: `${out}/${name}-${size}-invite-joined.png` });
      await page.waitForLoadState('networkidle');
      await page.reload();
      await page.locator('main').first().waitFor();
      await page.waitForLoadState('networkidle');
      assert.deepEqual(seen.redeem, [secret], `${when}: a reload doesn't join again`);
      // Signed in from the start, the same address opens the project, with no second join.
      await page.goto(app);
      await page.waitForLoadState('networkidle'); // leaving mid-request is an error in WebKit
      // While yoke.is is slow to say who this is, the page says what it is doing.
      let answer; const slow = new Promise(resolve => { answer = resolve; });
      await page.context().route('**/oauth/token', async route => { await slow; await route.fallback(); }, { times: 1 });
      await page.goto(invite);
      await page.getByText('Opening your invite…').waitFor();
      answer();
      await opened();
      assert.equal(await page.getByText('Opening your invite…').count(), 0, `${when}: the notice goes`);
      assert.equal(await box(page).count(), 0, `${when}: no form the second time`);
      assert.deepEqual([seen.redeem.length, seen.signIn], [1, 1], `${when}: one join, one sign-in`);
      assert.ok(!seen.sent.some(text => text.includes(key)), `${when}: the key left the page`);
      await done();
    }
    for (const down of [false, true]) {
      // Each wait on the way in says so, and no Join form shows while the join is under way. A
      // sign-in service that fails is said in plain words, in the form with the link.
      const when = `invite, ${down ? 'the sign-in service is down' : 'slow answers'}`;
      const { open, seen, done, context } = await profile(browser, viewport, 1797500000, { redeem: 'ok' });
      const page = await open();
      const hold = async (url) => {
        let answer; const slow = new Promise(resolve => { answer = resolve; });
        await context.route(url, async route => { await slow; await route.fallback(); });
        return answer;
      };
      const exchanged = await hold('**/oauth/token');
      await page.goto(app);
      await pressContinue(page);
      await page.getByText('Signing you in…').waitFor();
      exchanged();
      await signedIn(page);
      assert.equal(await page.getByText('Signing you in…').count(), 0, `${when}: the notice goes`);
      await page.waitForLoadState('networkidle');
      if (down) {
        await context.route('**/oauth/token', route => route.fulfill({ status: 500, headers: { 'access-control-allow-origin': app }, body: '' }));
        await page.goto(invite);
        await holds(page, when);
        assert.equal(await page.locator('.web-start-join .error').innerText(), "Yoke's sign-in service isn't working right now. Try again in a minute.");
        assert.deepEqual(seen.redeem, [], `${when}: nothing joined`);
      } else {
        const joined = await hold('**/redeem');
        await page.goto(invite);
        await page.getByText('Opening your project…').waitFor();
        await page.waitForTimeout(1000);
        assert.equal(await box(page).count(), 0, `${when}: no form while it joins`);
        joined();
        await page.locator('main.chat').getByText('Waiting to be let in').waitFor({ timeout: 15_000 });
        assert.deepEqual(seen.redeem, [secret], `${when}: joined once`);
      }
      await done();
    }
    for (const down of [false, true]) for (const next of ['Join', 'reload']) {
      // The join's own request fails: that is said in plain words, and trying again, by pressing
      // Join or by loading the page again, opens the project.
      const when = `invite, the join ${down ? "can't be sent" : 'fails'}, then ${next}`;
      const { open, seen, done, context } = await profile(browser, viewport, 1797500000, { redeem: ['fails', 'ok'], down });
      const page = await open();
      await page.goto(invite);
      await pressContinue(page);
      await holds(page, when);
      assert.equal(await page.locator('.web-start-join .error').innerText(), "Yoke couldn't join this project just now. Try again.", when);
      await page.waitForLoadState('networkidle');
      if (next === 'Join') await page.locator('.web-start-join form button[type=submit]').click();
      else {
        let answer; const slow = new Promise(resolve => { answer = resolve; });
        await context.route('**/redeem', async route => { await slow; await route.fallback(); });
        await page.reload();
        await page.locator('main.empty').getByText('Opening your project…').waitFor({ timeout: 15_000 }).catch(() => assert.fail(`${when}: the wait isn't said`));
        answer();
      }
      await page.locator('main.chat').getByText('Waiting to be let in').waitFor({ timeout: 15_000 }).catch(async () => assert.fail(`${when}: the project isn't open: ${(await page.locator('main').first().innerText()).slice(0, 200)}`));
      assert.deepEqual(seen.redeem, [secret, secret], `${when}: tried twice`);
      await done();
    }
    for (const next of ['Join', 'reload']) {
      // Someone with a project already isn't shown that one, under words about the other, while they wait.
      const when = `invite, with a project already, the join fails, then ${next}`;
      const mine = { project: 'e'.repeat(32), name: 'Garden plan', role: 'collaborator', admitted: true, host: 'Hana Ito', onServer: false };
      const { open, seen, done } = await profile(browser, viewport, 1797500000, { redeem: ['fails', 'fails', 'fails', 'ok'], projects: [mine] });
      const page = await open();
      await page.goto(invite);
      await pressContinue(page);
      await holds(page, when);
      await page.waitForLoadState('networkidle');
      if (next === 'Join') await page.locator('.web-start-join form button[type=submit]').click();
      else await page.reload();
      await page.locator('main.empty').getByText("Yoke couldn't join this project yet. Trying again…").waitFor({ timeout: 15_000 }).catch(async () => assert.fail(`${when}: it isn't said by itself: ${(await page.locator('main').first().innerText()).slice(0, 200)}`));
      await page.locator('main.chat').getByText('Waiting to be let in').waitFor({ timeout: 20_000 }).catch(() => assert.fail(`${when}: the project isn't open`));
      assert.equal(seen.redeem.length, 4, `${when}: tried until it joined`);
      await done();
    }
    for (const next of ['Join', 'reload']) for (const then of ['fails', 'used']) {
      // The second try goes wrong too: one that may still work is tried again by itself, and says
      // so; a refusal brings the form back with its reason.
      const when = `invite, the join fails, then ${next}, then ${then}`;
      const { open, seen, done } = await profile(browser, viewport, 1797500000, { redeem: ['fails', then, 'ok'] });
      const page = await open();
      await page.goto(invite);
      await pressContinue(page);
      await holds(page, when);
      await page.waitForLoadState('networkidle');
      if (next === 'Join') await page.locator('.web-start-join form button[type=submit]').click();
      else await page.reload();
      if (then === 'fails') {
        await page.locator('main.empty').getByText("Yoke couldn't join this project yet. Trying again…").waitFor({ timeout: 15_000 }).catch(() => assert.fail(`${when}: it isn't said`));
        await page.locator('main.chat').getByText('Waiting to be let in').waitFor({ timeout: 15_000 }).catch(() => assert.fail(`${when}: the project isn't open`));
        assert.deepEqual(seen.redeem, [secret, secret, secret], `${when}: tried until it joined`);
      } else {
        await page.locator('.web-start-join .error').getByText("This invite was already used, or isn't valid. Ask the owner for a new link.").waitFor({ timeout: 15_000 }).catch(() => assert.fail(`${when}: no reason in the form`));
        await page.waitForTimeout(1500);
        assert.deepEqual(seen.redeem, [secret, secret], `${when}: a refusal isn't tried again`);
      }
      await done();
    }
    for (const pasted of [false, true]) {
      // Back from the sign-in page, then Forward to it again: it still says what it joins, so it does.
      const when = `invite${pasted ? ' pasted' : ''}, Back, then Forward`;
      const { open, seen, done } = await profile(browser, viewport, null, { redeem: 'ok' });
      const page = await open();
      if (pasted) {
        await paste(page);
        await page.locator('.web-start-join form button[type=submit]').click();
        await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click();
      } else await page.goto(invite);
      await page.getByRole('heading', { name: 'Continue as Sam' }).waitFor();
      await page.goBack();
      await holds(page, `${when}, on the page again`);
      await page.waitForLoadState('networkidle');
      await page.goForward();
      await page.getByRole('heading', { name: 'Continue as Sam' }).waitFor();
      assert.match(await invited(page).innerText(), /Continue to join it with this account/);
      await pressContinue(page);
      await page.locator('main.chat').getByText('Waiting to be let in').waitFor({ timeout: 15_000 }).catch(() => assert.fail(`${when}: the project isn't open`));
      assert.deepEqual(seen.redeem, [secret], `${when}: joined once`);
      assert.equal(await page.evaluate(() => Object.values(sessionStorage).some(v => v.includes('/join/'))), false, `${when}: nothing stays in the tab`);
      await done();
    }
    {
      // Nobody is signed in on yoke.is: the page says that either way in works.
      const { open, done } = await profile(browser, viewport, null, { nobody: true });
      const page = await open();
      await page.goto(invite);
      await page.getByRole('heading', { name: 'Sign up or log in' }).waitFor({ timeout: 15_000 });
      assert.equal(await invited(page).innerText(), "You're invited to Dana's Garden. Sign up or log in to join: use your email address, whether or not you have an account.");
      await fits(page, invited(page), 'invite, nobody signed in');
      await page.screenshot({ path: `${out}/${name}-${size}-invite-sign-up.png` });
      await page.goto(`${relay}/sign-in`);
      await page.getByRole('heading', { name: 'Sign up or log in' }).waitFor();
      assert.equal(await invited(page).isVisible(), false, 'a sign-in with no invite says nothing of one');
      await done();
    }
    {
      // A trip to GitHub and back still names the project, and GitHub isn't told of it.
      const when = 'invite, by way of GitHub';
      const { open, seen, done } = await profile(browser, viewport, null, { withGithub: true });
      const page = await open();
      const byGithub = async () => {
        const press = page.getByRole('button', { name: 'Continue with GitHub' });
        // GitHub doesn't answer the first press, so the page stays as it was when it left.
        seen.staying = true;
        const asked = page.waitForResponse(response => response.url().startsWith(github));
        await press.click();
        assert.doesNotMatch(decodeURIComponent(decodeURIComponent((await asked).url())), /Garden|invited/, `${when}: GitHub isn't told`);
        assert.equal(await page.evaluate(() => sessionStorage.getItem('yoke-sign-in-invited')), `invited=${encodeURIComponent("Dana's Garden")}`, `${when}: kept as the page is left`);
        seen.staying = false;
        await press.click();
      };
      const line = "You're invited to Dana's Garden. Sign up or log in to join: use your email address or GitHub, whether or not you have an account.";
      await page.goto(invite);
      await page.getByRole('heading', { name: 'Sign up or log in' }).waitFor({ timeout: 15_000 });
      assert.equal(await invited(page).innerText(), line);
      await byGithub();
      await page.getByText('Could not sign in with GitHub').waitFor({ timeout: 15_000 });
      assert.equal(await invited(page).innerText(), line, `${when}, refused there`);
      await fits(page, invited(page), `${when}, refused there`);
      await page.screenshot({ path: `${out}/${name}-${size}-invite-github-refused.png` });
      await byGithub();
      await page.getByRole('heading', { name: 'What’s your email address?' }).waitFor({ timeout: 15_000 });
      assert.equal(await invited(page).innerText(), "You're invited to Dana's Garden. Add your email address to join.", `${when}, no address from there`);
      await fits(page, invited(page), `${when}, no address from there`);
      await page.screenshot({ path: `${out}/${name}-${size}-invite-github-address.png` });
      assert.equal(await page.evaluate(() => sessionStorage.getItem('yoke-sign-in-invited')), null, `${when}: nothing stays in the tab`);
      await done();
    }
    {
      // A used or expired link says so, with the form to paste another.
      const when = 'invite, used';
      const { open, seen, done } = await profile(browser, viewport, null, { redeem: 'used' });
      const page = await open();
      await page.goto(invite);
      await pressContinue(page);
      await holds(page, when);
      const why = page.locator('.web-start-join .error');
      assert.match(await why.innerText(), /invite/i, `${when}: says why`);
      await shot(page, 'invite-used');
      assert.equal(seen.redeem.length, 1, `${when}: tried once`);
      await done();
    }
    {
      // Back can show the page as it was left. The sign-in page never answers here, so this one stays.
      const when = 'invite, page restored';
      const { open, seen, done, context } = await profile(browser, viewport, null);
      await context.route(`${relay}/sign-in?*`, route => route.fulfill({ status: 204 }));
      const page = await open();
      const asked = page.waitForRequest(request => request.url().startsWith(`${relay}/sign-in?`));
      await page.goto(invite);
      await page.getByText('Opening sign-in…').waitFor();
      await asked;
      await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await holds(page, when);
      assert.equal(await page.getByText('Opening sign-in…').count(), 0, `${when}: the notice goes`);
      const left = () => page.evaluate(() => Object.values(sessionStorage).some(v => v.includes('/join/')));
      assert.equal(await left(), false, `${when}: nothing stays in the tab`);
      // Signing in for something else then has nothing to do with the invite.
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      for (const step of [/^Create project/, /^Hosted/, /^On yoke\.is/, 'Sign up or log in']) await page.locator('.web-start').getByRole('button', { name: step }).click();
      const next = page.waitForRequest(request => request.url().startsWith(`${relay}/sign-in?`));
      await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click();
      await next;
      assert.equal(await left(), false, `${when}: that sign-in carries no invite`);
      kept(seen, when);
      await done();
    }
    for (const refuse of [false, true]) for (const pick of ['.web-invited button', '.web-welcome > button']) {
      const when = `invite, ${pick}${refuse ? ', refused' : ''}`;
      // With a project of their own listed too, the invite still comes first.
      const mine = { project: 'b'.repeat(32), name: 'Garden', role: 'owner', admitted: true, host: 'Sam Rivera', onServer: false };
      const { open, seen, done } = await profile(browser, viewport, null, { refuse, redeem: 'used', projects: [mine] });
      const page = await open();
      await paste(page);
      await holds(page, `${when}, signed out`);
      assert.equal(seen.signIn, 0);
      if (!refuse) await shot(page, 'invite-signed-out');
      await page.locator(pick, { hasText: 'Sign up or log in' }).click();
      await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click();
      await pressContinue(page);
      if (refuse) await page.getByText("Sign-in didn't finish.").waitFor({ timeout: 15_000 });
      else await signedIn(page);
      await holds(page, `${when}, after signing in`);
      if (!refuse) {
        await shot(page, 'invite-after-sign-in');
        assert.equal(await page.evaluate(() => Object.values(sessionStorage).some(v => v.includes('/join/'))), false, 'the link is taken from the tab once read');
        kept(seen, when);
        // A second invite opened in the same tab, signed in from the start.
        await settled(page);
        await page.goto(app);
        await signedIn(page);
        await settled(page);
        await page.goto(invite);
        await signedIn(page);
        await holds(page, `${when}, signed in already`);
        assert.deepEqual(seen.redeem, [secret], `${when}: tried once, by opening it and not by signing in`);
      } else kept(seen, when);
      assert.ok(!seen.sent.some(text => text.includes(key)), `${when}: the key left the page`);
      await done();
    }
    // This browser has someone else's projects, and the person says no to removing them: they stay
    // signed out, are told, and still have the link.
    for (const pick of ['.web-start-join form button[type=submit]', '.web-invited button']) {
      const when = `invite, ${pick}, account switch declined`;
      const { open, seen, done } = await profile(browser, viewport, null, { decline: true });
      const page = await open();
      await paste(page);
      await holds(page, when);
      await margosProjects(page);
      await page.locator(pick).click();
      await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click();
      await pressContinue(page);
      await page.waitForURL(`${app}/`);
      await page.locator('.web-welcome').waitFor();
      await page.waitForLoadState('networkidle');
      await holds(page, `${when}, back on the page`);
      await page.getByText("Sign-in didn't finish. Choose Use a different account on the sign-in page to log in as Margo, or use another browser profile.").waitFor();
      assert.equal(await page.locator('.app-bar').count(), 0, `${when}: signed out`);
      await shot(page, 'invite-switch-declined');
      kept(seen, when);
      await done();
    }
    {
      // A link this app can't use stays in the box with the reason, instead of going without a word.
      const when = 'invite for another server';
      const { open, seen, done } = await profile(browser, viewport, 0);
      const page = await open();
      await page.goto(invite.replace(`relay=${relay}`, 'relay=https://elsewhere.example'));
      await holds(page, when);
      await page.locator('.web-start-join .error').getByText('This invite names an untrusted server. Ask the owner for a new link.').waitFor();
      assert.equal(seen.signIn, 0, `${when}: no sign-in for a link that can't work`);
      await page.locator('.web-invited button').click();
      await page.getByText('To sign in without it, clear the box.').waitFor();
      assert.equal(await page.locator('.dialog.signin').count(), 0, `${when}: no sign-in step`);
      await holds(page, `${when}, after the press`);
      await shot(page, 'invite-refused');
      kept(seen, when);
      await done();
    }
    // Leaving the sign-in page, whichever button led there: Back brings the link back to the box,
    // and whoever signs in next in this tab gets nothing of it.
    // `uat` is the yoke.is sign-in: with none, the app waits for a press instead of signing in itself.
    // `pasted`: the link was typed into the box at the app's own address.
    for (const pick of ['.web-start-join form button[type=submit]', '.web-invited button']) for (const [back, uat, pasted] of [[true, 1797500000], [true, null, true], [false, 1797500000], [false, 0], [false, null, true]]) {
      if (!pasted && pick === '.web-invited button') continue; // only a pasted link is there to press
      const when = `invite${pasted ? ' pasted' : ''}, ${pick}, ${back ? 'Back' : 'left'}, yoke.is sign-in ${uat}`;
      const { open, seen, done, context } = await profile(browser, viewport, uat);
      const page = await open();
      if (pasted) {
        await paste(page);
        await holds(page, when);
        await page.locator(pick).click();
        await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click();
      } else await page.goto(invite);
      await page.getByRole('heading', { name: 'Continue as Sam' }).waitFor();
      if (back) {
        // They signed in on that page before going back.
        if (pasted) await context.addCookies([{ name: '__client_uat', value: '1797500000', domain: '.yoke.is', path: '/', secure: true, sameSite: 'Lax' }]);
        await page.goBack();
        await holds(page, `${when}, on the page again`);
      } else {
        await page.goto(app);
        if (!uat) {
          await signedOut(page);
          await empty(page, `${when}: the next person sees no invite`);
          await page.locator('.web-welcome > button', { hasText: 'Sign up or log in' }).click();
          await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click();
        }
        await pressContinue(page);
        await signedIn(page);
        await empty(page, `${when}: the next sign-in shows no invite`);
      }
      assert.equal(await page.evaluate(() => Object.values(sessionStorage).some(v => v.includes('/join/'))), false, `${when}: nothing stays in the tab`);
      kept(seen, when);
      await done();
    }
    // The next start fails: it still leaves nothing for whoever goes back to the app or the sign-in page.
    for (const steps of [1, 2]) {
      const when = `invite, a start that fails, Back ${steps}`;
      const { open, seen, done, context } = await profile(browser, viewport, null);
      const page = await open();
      await page.goto(invite);
      await page.getByRole('heading', { name: 'Continue as Sam' }).waitFor();
      await context.route(`${app}/web-config.json`, route => route.fulfill({ status: 503 }));
      await page.goto(app);
      await page.getByText("Yoke couldn't start in this browser.").waitFor();
      assert.equal(await page.evaluate(() => Object.values(sessionStorage).some(v => v.includes('/join/'))), false, `${when}: nothing stays in the tab`);
      await context.unroute(`${app}/web-config.json`);
      if (steps === 1) {
        await page.goto(`${relay}/`);
        await page.goBack();
        await signedOut(page);
      } else {
        await page.goBack();
        await pressContinue(page);
        await signedIn(page);
      }
      await empty(page, `${when}: no invite shows`);
      kept(seen, when);
      await done();
    }
  }
  {
    // A shared task's link waits in the tab through its own sign-in, and only that one.
    const link = `${app}/#${new URLSearchParams({ room: 'd'.repeat(32), kind: 'task', id: 'arrival-task' })}`;
    const kept = page => page.evaluate(() => Object.values(sessionStorage).some(v => v.includes('arrival-task')));
    // This browser never joined the project, so opening the item says so.
    const opened = page => page.getByText(/this browser no longer has the key to this project/i);
    const leave = async (when, uat, { decline = false } = {}) => {
      const visit = await profile(browser, viewport, uat, { decline });
      const page = await visit.open();
      await page.goto(link);
      const logIn = page.locator('.dialog.signin').getByRole('button', { name: 'Log in' });
      // The app makes its database before this step shows.
      await logIn.waitFor();
      if (decline) await margosProjects(page);
      await logIn.click();
      await page.getByRole('heading', { name: 'Continue as Sam' }).waitFor();
      // The sign-in page is another origin, so read the app's own storage as the tab next opens it.
      await page.addInitScript(() => { window.itemOnArrival = sessionStorage.getItem('yoke.web.pendingSharedItem'); });
      return { ...visit, page, waited: async () => assert.ok(await page.evaluate(() => window.itemOnArrival), `${when}: the item was waiting in the tab`) };
    };
    // The sign-in page remembers the first Continue for a moment, and may carry on without another.
    const continued = async (page) => {
      const proceed = page.getByRole('button', { name: 'Continue', exact: true });
      const finished = page.locator('.app-bar');
      await proceed.or(finished).first().waitFor({ timeout: 15_000 });
      if (await proceed.isVisible()) await proceed.click();
      await signedIn(page);
    };
    const nothing = async (page, when) => {
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(1000);
      assert.equal(await opened(page).count(), 0, `${when}: the next person isn't taken to the item`);
      assert.equal(await kept(page), false, `${when}: nothing stays in the tab`);
    };
    {
      const { page, waited, done } = await leave('shared item', 1797500000);
      await pressContinue(page);
      await signedIn(page);
      await waited();
      await opened(page).waitFor();
      assert.equal(await kept(page), false, 'shared item: taken from the tab once read');
      await done();
    }
    // Back from the sign-in page is the same person: the item's own sign-in step is there again.
    for (const uat of [1797500000, 0]) {
      const when = `shared item, Back, yoke.is sign-in ${uat}`;
      const { page, done } = await leave(when, uat);
      await page.goBack();
      await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click({ timeout: 15_000 }).catch(() => assert.fail(`${when}: no sign-in step`));
      await pressContinue(page);
      await signedIn(page);
      await opened(page).waitFor({ timeout: 15_000 }).catch(() => assert.fail(`${when}: the item is lost`));
      assert.equal(await kept(page), false, `${when}: taken from the tab once read`);
      await done();
    }
    // A sign-in that comes back refused or failed: trying again still reaches the item, but only
    // from that page. Whoever opens the app in the tab after it gets nothing.
    const failures = {
      refused: [`${issuer}/oauth/authorize?*`, (route) => {
        const asked = new URL(route.request().url()).searchParams;
        const to = `${asked.get('redirect_uri')}?${new URLSearchParams({ state: asked.get('state'), error: 'access_denied' })}`;
        return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(to)})</script>` });
      }],
      'token exchange failed': [`${issuer}/oauth/token`, route => route.fulfill({ status: 503, headers: { 'access-control-allow-origin': app } })],
    };
    for (const [failure, [url, answer]] of Object.entries(failures)) for (const retry of [true, false]) {
      const when = `shared item, ${failure}, ${retry ? 'tried again' : 'left'}`;
      const { page, waited, done, context } = await leave(when, 1797500000);
      let failed = 0;
      await context.route(url, (route) => { failed++; return answer(route); });
      await pressContinue(page);
      await page.getByText(`Sign-in didn't finish. ${failure === 'refused' ? 'Try signing in again.' : "Yoke's sign-in service isn't working right now. Try again in a minute."}`).waitFor({ timeout: 15_000 });
      await waited();
      assert.equal(failed, 1, `${when}: the sign-in failed once`);
      assert.equal(await kept(page), false, `${when}: nothing waits in the tab`);
      await context.unroute(url);
      if (retry) {
        await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click({ timeout: 15_000 }).catch(() => assert.fail(`${when}: no sign-in step`));
      } else {
        await page.waitForLoadState('networkidle');
        // Signed in on yoke.is, so the app starts the next sign-in by itself.
        await page.goto(app, { waitUntil: 'commit' });
      }
      await continued(page);
      if (retry) await opened(page).waitFor({ timeout: 15_000 }).catch(() => assert.fail(`${when}: the item is lost`));
      else await nothing(page, when);
      assert.equal(await kept(page), false, `${when}: taken from the tab once read`);
      await done();
    }
    {
      // Saying no to removing someone else's projects is the same person too: trying again and
      // saying yes reaches the item.
      const when = 'shared item, account switch declined';
      const { page, seen, waited, done } = await leave(when, 1797500000, { decline: true });
      await pressContinue(page);
      await page.getByText("Sign-in didn't finish. Choose Use a different account on the sign-in page to log in as Margo, or use another browser profile.").waitFor({ timeout: 15_000 });
      await waited();
      assert.equal(await kept(page), false, `${when}: nothing waits in the tab`);
      seen.decline = false;
      await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click({ timeout: 15_000 }).catch(() => assert.fail(`${when}: no sign-in step`));
      await continued(page);
      await opened(page).waitFor({ timeout: 15_000 }).catch(() => assert.fail(`${when}: the item is lost`));
      assert.equal(await kept(page), false, `${when}: taken from the tab once read`);
      await done();
    }
    {
      // A callback this tab never asked for isn't the first person coming back.
      const when = 'shared item, a stray callback';
      const { page, waited, done } = await leave(when, 1797500000);
      await page.goto(`${app}/oauth/callback?code=stray&state=stray`);
      await page.getByText("Sign-in didn't finish.").waitFor({ timeout: 15_000 });
      await waited();
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(1000);
      assert.equal(await page.locator('.dialog.signin').count(), 0, `${when}: no step for the item`);
      await page.locator('.web-welcome > button', { hasText: 'Sign up or log in' }).click();
      await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click();
      await pressContinue(page);
      await signedIn(page);
      await nothing(page, when);
      await done();
    }
    // `uat` is the yoke.is sign-in: with one, the app starts the next sign-in by itself.
    for (const uat of [1797500000, 0]) {
      const when = `shared item, sign-in abandoned, yoke.is sign-in ${uat}`;
      const { page, waited, done } = await leave(when, uat);
      if (uat) await page.goto(app, { waitUntil: 'commit' });
      else {
        await page.goto(app);
        await signedOut(page);
        await waited();
        await nothing(page, `${when}, signed out`);
        await page.locator('.web-welcome > button', { hasText: 'Sign up or log in' }).click();
        await page.locator('.dialog.signin').getByRole('button', { name: 'Log in' }).click();
      }
      await pressContinue(page);
      await signedIn(page);
      await nothing(page, when);
      await done();
    }
    {
      const when = 'shared item, a start that fails';
      const { page, waited, done, context } = await leave(when, null);
      await context.route(`${app}/web-config.json`, route => route.fulfill({ status: 503 }));
      await page.goto(app);
      await page.getByText("Yoke couldn't start in this browser.").waitFor();
      await waited();
      assert.equal(await kept(page), false, `${when}: nothing stays in the tab`);
      await context.unroute(`${app}/web-config.json`);
      // Back to the first sign-in page, which the next person finishes.
      await page.goBack();
      await pressContinue(page);
      await signedIn(page);
      await nothing(page, when);
      await done();
    }
  }
  console.log(`${name} ${size}: landing, Open Yoke, sign out, a project on the Mac, refusal, signed-out visits, invite links and shared items passed.`);
}

await mkdir(out, { recursive: true });
const failed = [];
await Promise.all(Object.entries({ chromium, webkit }).map(async ([name, type]) => {
  const browser = await type.launch({ proxy });
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) await check(name, browser, viewport);
  } catch (error) { failed.push(`${name}: ${error.stack}`); } finally { await browser.close(); }
}));
if (failed.length) { console.error(failed.join('\n')); process.exitCode = 1; }
