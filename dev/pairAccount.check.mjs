// Headless check that every screen of pairing an iPhone says which Yoke account it needs and why:
// the Mac's Settings → Your phone, the iPhone app while signed out or signed in with another
// account, and the sign-in page it opens (Clerk stood in for; every request answered here).
// The sign-in page is built from the folder this runs in, so with --base both runs show this checkout's.
//   python3 scripts/check-ui.py -- node dev/pairAccount.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
await mkdir(out, { recursive: true });
const failed = [];
const says = async (where, scope, words) => {
  const text = (await scope.innerText()).replace(/\s+/g, ' ');
  if (!text.includes(words)) failed.push(`${where} says: ${text}`);
};

const issuer = 'https://clerk.yoke.is';
const bundled = await build({ entryPoints: ['relay/src/sign-in.ts'], bundle: true, write: false, format: 'esm', loader: { '.html': 'text', '.svg': 'text', '.js': 'text' } });
const { signInPage } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const env = { CLERK_ISSUER: issuer, CLERK_AUDIENCE: 'app', CLERK_PUBLISHABLE_KEY: `pk_live_${Buffer.from('clerk.yoke.is$').toString('base64').replace(/=+$/, '')}` };
const logo = await readFile('src/assets/yoke-logo.svg', 'utf8');
const authorize = `${issuer}/oauth/authorize?client_id=app&response_type=code&redirect_uri=${encodeURIComponent('is.yoke.ios://oauth/callback')}`;

/** In the iPhone app's page: answers `invoke` as src-tauri-ios does. */
function core({ link, account }) {
  const answers = { account_state: account, link_state: link, 'plugin:app|version': '0.1.0' };
  let id = 0;
  window.__TAURI_INTERNALS__ = { transformCallback: () => id++, invoke: async (cmd) => answers[cmd] ?? null };
}

for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch();
  try {
    const mac = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    mac.setDefaultTimeout(12_000);
    for (const [state, query, words] of [
      ['signed-in', '&signedin=1', 'To connect your iPhone to this Mac, log in on the phone with the same Yoke account as this Mac: ana@example.com.'],
      ['signed-out', '', 'To connect your iPhone to this Mac, sign in on both with the same Yoke account.'],
    ]) {
      await mac.goto(`${process.env.YOKE_MOCK_URL}?update=none${query}`);
      await mac.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await mac.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
      const section = mac.locator('section.phone');
      await section.getByRole('button', { name: 'Pair iPhone' }).click();
      await section.locator('img.phone-qr').waitFor();
      await mac.waitForTimeout(300);
      await says(`${engine}: Your phone, ${state}`, section, words);
      await section.screenshot({ path: `${out}/${engine}-mac-${state}-${tag}.png` });
      if (state === 'signed-in') {
        const macsBefore = await mac.locator('section.your-macs-section').innerText();
        // Settings stays open over a sign-out from the account menu.
        await mac.evaluate(async () => {
          await window.__TAURI_INTERNALS__.invoke('auth_sign_out');
          await (await import('/src/signin.ts')).loadPerson();
        });
        await mac.waitForTimeout(500);
        if ((await section.innerText()).includes('ana@example.com')) failed.push(`${engine}: Your phone still names the account signed out`);
        if (await section.locator('img.phone-qr').count()) failed.push(`${engine}: the code outlives the sign-out`);
        const macs = await mac.locator('section.your-macs-section').innerText();
        if (macs === macsBefore) failed.push(`${engine}: Paired Macs still shows the account signed out: ${macs}`);
      }
    }
    await mac.close();

    for (const [state, link, account, tab, words] of [
      ['signed-out', 'signed_out', { kind: 'signed_out' }, 'Projects', 'To connect this phone to studio, log in from Settings with the same Yoke account as on that Mac.'],
      ['signed-out-settings', 'signed_out', { kind: 'signed_out' }, 'Settings', 'Log in with the same Yoke account as your Mac, so this phone can connect to it.'],
      ['other-account', 'mismatch', { kind: 'signed_in', person: { sub: 'u2', name: 'Sam', email: 'sam@example.com' } }, 'Projects', 'This phone is signed in with a different Yoke account from the one studio uses.'],
    ]) {
      const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
      phone.setDefaultTimeout(12_000);
      await phone.addInitScript(core, { link: { kind: link, mac: 'studio' }, account });
      await phone.goto(new URL('/mobile.html', process.env.YOKE_MOCK_URL).href);
      await phone.getByRole('button', { name: tab }).tap();
      await phone.waitForTimeout(300);
      await says(`${engine}: the phone, ${state}`, phone.locator('.phone'), words);
      assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= 390), `${state} fits the phone's width`);
      await phone.screenshot({ path: `${out}/${engine}-phone-${state}-${tag}.png` });
      await phone.close();
    }

    for (const [state, user] of [['email', 'null'], ['continue', "{ firstName: 'Sam' }"]]) {
      const page = await browser.newPage({ viewport: { width: 390, height: 700 }, deviceScaleFactor: 2 });
      page.setDefaultTimeout(12_000);
      await page.route('**/*', async (route) => {
        const at = new URL(route.request().url());
        if (at.origin === issuer) return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, contentType: 'text/javascript', body: `window.Clerk = { async load() {}, session: { id: 's' }, client: {}, user: ${user} };` });
        if (at.pathname === '/auth-logo.svg') return route.fulfill({ contentType: 'image/svg+xml', body: logo });
        const answer = signInPage(env, { search: at.search });
        return route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: await answer.text() });
      });
      await page.goto(`https://yoke.is/sign-in?resume=${encodeURIComponent(authorize)}`);
      await page.locator('button[type="submit"]:enabled').waitFor();
      await says(`${engine}: the sign-in page, ${state}`, page.locator('main'), 'To connect your iPhone to your Mac, use the same Yoke account here as on the Mac.');
      await page.screenshot({ path: `${out}/${engine}-sign-in-${state}-${tag}.png` });
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
assert.deepEqual(failed, []);
console.log('ok: every pairing screen says which account, and why');
