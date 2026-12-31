import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../src/index';
import { signInPage } from '../src/sign-in';
const config = { CLERK_ISSUER: 'https://clerk.yoke.test', CLERK_AUDIENCE: 'desktop-test', CLERK_PUBLISHABLE_KEY: 'pk_test_' + btoa('clerk.yoke.test$').replace(/=+$/, '') };

describe('hosted Yoke sign-in page', () => {
  it('serves a branded email-code page with public config and a nonce policy', async () => {
    const page = signInPage({ ...config, CLERK_SECRET_KEY: 'sk_test_never_expose' });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Sign up or log in');
    expect(html).toContain('>Sign up</button>');
    expect(html).toContain('>or log in</a>');
    expect(html).toContain('form_identifier_not_found');
    expect(html).not.toContain('sk_test_never_expose');
    expect(html).not.toContain('Preview');
    expect(html).not.toContain('Secured by Clerk');
    expect(html).not.toContain('{{AUTH_SCRIPTS}}');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const nonce = html.match(/<script nonce="([^"]+)"/)![1];
    expect(page.headers.get('content-security-policy')).toContain(`'nonce-${nonce}'`);
  });
  it("loads Clerk's current SDK and lets its bot protection and worker run", async () => {
    const page = signInPage(config);
    const html = await page.text();
    expect(html).toContain('src="https://clerk.yoke.test/npm/@clerk/clerk-js@6/dist/clerk.browser.js"');
    const csp = Object.fromEntries(page.headers.get('content-security-policy')!.split(';').map((d) => { const [name, ...sources] = d.trim().split(/\s+/); return [name, sources]; }));
    expect(csp['script-src']).toContain('https://*.protect.clerk.com');
    expect(csp['connect-src']).toContain('https://*.protect.clerk.com:*');
    expect(csp['frame-src']).toContain('https://*.protect.clerk.com');
    expect(csp['worker-src']).toEqual(["'self'", 'blob:']);
    expect(csp['script-src']).not.toContain("'unsafe-inline'");
  });
  it("gives Clerk's human check the form's spacing and the full width of the Sign up button", async () => {
    const html = await signInPage(config).text();
    expect(html).toMatch(/<div id="clerk-captcha" data-cl-size="flexible"><\/div>/);
    expect(html).toContain('#clerk-captcha:not(:empty),#clerk-protect-check.showing{margin-top:18px}');
  });
  it('wraps a long email in the heading, and says "Signing you in…" while a sign-in made here comes back', async () => {
    const page = signInPage(config);
    const html = await page.text();
    expect(html).toContain('h1,.wait{font-size:24px;font-weight:700;line-height:1.2;margin:0 0 28px;letter-spacing:-.5px;overflow-wrap:anywhere}');
    expect(html).toContain('<p class="wait" role="status">Signing you in…</p>');
    expect(html).toContain('.wait,.resuming main>:not(img,.wait){display:none}.resuming .wait{display:block}');
    // It runs before the card is drawn, under the page's nonce.
    const nonce = /'nonce-([^']+)'/.exec(page.headers.get('content-security-policy')!)![1];
    expect(html.indexOf(`<body><script nonce="${nonce}">`)).toBeGreaterThan(0);
    expect(html.indexOf(`<body><script nonce="${nonce}">`)).toBeLessThan(html.indexOf('<main'));
    expect(html).toContain("sessionStorage.getItem('yoke-sign-in-continue')");
  });
  it("tells only the web app's page that its home signs in with the relay's own client", async () => {
    const pageConfig = (html: string) => JSON.parse(/mountExistingSession\(window\.Clerk, (\{.*?\})\);/.exec(html)![1]);
    expect(pageConfig(await signInPage(config, { home: 'https://app.yoke.is/', webHome: true }).text()).homeClient).toBe(config.CLERK_AUDIENCE);
    expect(pageConfig(await signInPage(config, { home: 'https://yoke.is/preview-open/ydp-1' }).text())).not.toHaveProperty('homeClient');
    expect(pageConfig(await signInPage(config).text())).not.toHaveProperty('homeClient');
  });
  it("keeps a phone's browser from zooming in on its fields, and gives the log-in link a full tap", async () => {
    const html = await signInPage(config).text();
    const rule = (selector: string) => new RegExp(`(?:^|[}>])${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\{([^}]*)\\}`).exec(html)?.[1] ?? '';
    const px = (decls: string, prop: string) => Number(new RegExp(`(?:^|;)${prop}:(\\d+(?:\\.\\d+)?)px`).exec(decls)?.[1] ?? NaN);
    // iPhone Safari zooms the page when a field under 16px takes focus.
    for (const selector of ['input', '.team']) expect(px(rule(selector), 'font-size'), selector).toBeGreaterThanOrEqual(16);
    const link = rule('.switch');
    expect(link).toContain('display:block');
    expect(px(link, 'min-height')).toBeGreaterThanOrEqual(44);
  });
  it('serves the page that verifies an address on an account, under the same policy', async () => {
    const at = (path: string, method = 'GET') => worker.fetch(new Request(`https://relay.test${path}`, { method }), { ...env, ...config } as never);
    const page = await at('/sign-in/verify-email');
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('<title>Verify your email address · Yoke</title>');
    expect(html).toContain('<h1>Verify your email address</h1>');
    expect(html).toContain('mountVerifyEmail(window.Clerk, accountParam(location.hash))');
    // Nothing of the sign-in form is left to use before the script has run.
    expect(html).toContain('<form></form>');
    expect(html).not.toContain('mountEmailPage(window.Clerk');
    expect(html).not.toMatch(/\{\{[A-Z_]+\}\}/);
    const bare = (csp: string | null) => csp!.replace(/'nonce-[^']+'/g, 'nonce');
    expect(bare(page.headers.get('content-security-policy'))).toBe(bare(signInPage(config).headers.get('content-security-policy')));
    expect((await at('/sign-in/verify-email', 'POST')).status).toBe(405);
  });
  it('rejects incomplete or mismatched public configuration', () => {
    for (const value of [{}, { ...config, CLERK_ISSUER: 'http://evil.test' }, { ...config, CLERK_PUBLISHABLE_KEY: 'pk_test_' + btoa('other.test$').replace(/=+$/, '') }])
      expect(signInPage(value).status).toBe(503);
  });
});

describe("the sign-in page and the Mac app's own client", () => {
  const config_of = async (env: Parameters<typeof signInPage>[0], search = '') =>
    JSON.parse(/mountEmailPage\(window\.Clerk, (\{.*?\})\);/.exec(await signInPage(env, { search }).text())![1]);
  it('gives the page each instance\'s own Mac client, and none when it is not set', async () => {
    expect(await config_of(config)).not.toHaveProperty('mac');
    expect(await config_of({ ...config, CLERK_MAC_AUDIENCE: 'mac-test' })).toMatchObject({ client: 'desktop-test', mac: 'mac-test' });
    const alt = { ...config, CLERK_MAC_AUDIENCE: 'mac-test', CLERK_ALT_ISSUER: 'https://clerk.next.test', CLERK_ALT_AUDIENCE: 'desktop-next', CLERK_ALT_MAC_AUDIENCE: 'mac-next', CLERK_ALT_PUBLISHABLE_KEY: 'pk_live_' + btoa('clerk.next.test$').replace(/=+$/, '') };
    expect(await config_of(alt, '?resume=' + encodeURIComponent('https://clerk.next.test/oauth/authorize'))).toMatchObject({ client: 'desktop-next', mac: 'mac-next' });
  });
  it("gives the page each instance's own web client, and none when it is not set", async () => {
    expect(await config_of(config)).not.toHaveProperty('web');
    expect(await config_of({ ...config, CLERK_WEB_AUDIENCE: 'web-test' })).toMatchObject({ client: 'desktop-test', web: 'web-test' });
    const alt = { ...config, CLERK_WEB_AUDIENCE: 'web-test', CLERK_ALT_ISSUER: 'https://clerk.next.test', CLERK_ALT_AUDIENCE: 'desktop-next', CLERK_ALT_WEB_AUDIENCE: 'web-next', CLERK_ALT_PUBLISHABLE_KEY: 'pk_live_' + btoa('clerk.next.test$').replace(/=+$/, '') };
    expect(await config_of(alt, '?redirect_url=' + encodeURIComponent('https://clerk.next.test/oauth/authorize/continue'))).toMatchObject({ client: 'desktop-next', web: 'web-next' });
  });
});

describe('the sign-in page with a second Clerk instance', () => {
  const pk = (host: string) => 'pk_live_' + btoa(`${host}$`).replace(/=+$/, '');
  const both = { ...config, CLERK_ALT_ISSUER: 'https://clerk.next.test', CLERK_ALT_AUDIENCE: 'desktop-next', CLERK_ALT_PUBLISHABLE_KEY: pk('clerk.next.test') };
  const resume = (origin: string) => '?resume=' + encodeURIComponent(`${origin}/oauth/authorize?client_id=x&response_type=code`);
  const served = async (env: Parameters<typeof signInPage>[0], search: string) => {
    const html = await (signInPage(env, { search })).text();
    return { issuer: html.includes('src="https://clerk.next.test/') ? 'next' : html.includes('src="https://clerk.yoke.test/') ? 'main' : 'none', client: html.includes('"desktop-next"') ? 'next' : 'main' };
  };

  it("serves the instance whose authorization it resumes, each with its own app and key", async () => {
    expect(await served(both, resume('https://clerk.next.test'))).toEqual({ issuer: 'next', client: 'next' });
    expect(await served(both, '?redirect_url=' + encodeURIComponent('https://clerk.next.test/oauth/authorize'))).toEqual({ issuer: 'next', client: 'next' });
    expect(await served(both, resume('https://accounts.next.test').replace('oauth%2Fauthorize', 'oauth-consent'))).toEqual({ issuer: 'next', client: 'next' });
    expect((await signInPage(both, { search: resume('https://clerk.next.test') }).text())).toContain(both.CLERK_ALT_PUBLISHABLE_KEY);
    expect(await served(both, resume('https://clerk.yoke.test'))).toEqual({ issuer: 'main', client: 'main' });
  });

  it('serves the first instance for anything else, or when the second is not fully set', async () => {
    expect(await served(both, '')).toEqual({ issuer: 'main', client: 'main' });
    expect(await served(both, resume('https://clerk.next.test.evil'))).toEqual({ issuer: 'main', client: 'main' });
    expect(await served(both, '?resume=not-a-url')).toEqual({ issuer: 'main', client: 'main' });
    const { CLERK_ALT_PUBLISHABLE_KEY: _, ...noKey } = both;
    expect(await served(noKey, resume('https://clerk.next.test'))).toEqual({ issuer: 'main', client: 'main' });
  });

  it("matches a development instance's account portal, and only its own", async () => {
    const dev = { ...config, CLERK_ALT_ISSUER: 'https://brave-fox-1.clerk.accounts.dev', CLERK_ALT_AUDIENCE: 'desktop-next', CLERK_ALT_PUBLISHABLE_KEY: 'pk_test_' + btoa('brave-fox-1.clerk.accounts.dev$').replace(/=+$/, '') };
    const html = async (origin: string) => (await signInPage(dev, { search: '?redirect_url=' + encodeURIComponent(`${origin}/oauth-consent`) }).text()).includes('src="https://brave-fox-1.clerk.accounts.dev/');
    expect(await html('https://brave-fox-1.accounts.dev')).toBe(true);
    expect(await html('https://other-cat-2.accounts.dev')).toBe(false);
  });

  it("refuses a second instance whose key names another host", () => {
    expect(signInPage({ ...both, CLERK_ALT_PUBLISHABLE_KEY: pk('clerk.other.test') }, { search: resume('https://clerk.next.test') }).status).toBe(503);
  });
});

describe('where the page sends someone once Clerk is done', () => {
  const live = { ...env, CLERK_PUBLISHABLE_KEY: 'pk_test_' + btoa('clerk.yoke.test$').replace(/=+$/, '') };
  const home = async (url: string) => {
    const page = await worker.fetch(new Request(url), live);
    expect(page.status, url).toBe(200);
    return JSON.parse(/mountEmailPage\(window\.Clerk, (\{.*?\})\);/.exec(await page.text())![1]).home;
  };
  it("lands in the web app after signing up or in from yoke.is, with nothing to resume", async () => {
    expect(await home('https://yoke.is/sign-up')).toBe('https://app.yoke.is/');
    expect(await home('https://yoke.is/sign-in')).toBe('https://app.yoke.is/');
  });
  it('keeps the default on any other host', async () => {
    expect(await home('https://relay-staging.yoke.is/sign-up')).toBe('https://yoke.is/');
    expect(await home('https://app.yoke.is.evil.test/sign-in')).toBe('https://yoke.is/');
  });
  it("says only yoke.is's page goes on to a home that signs in with the relay's own client", async () => {
    const pageConfig = async (url: string) => JSON.parse(/mountEmailPage\(window\.Clerk, (\{.*?\})\);/.exec(await (await worker.fetch(new Request(url), live)).text())![1]);
    expect((await pageConfig('https://yoke.is/sign-in')).homeClient).toBe(live.CLERK_AUDIENCE);
    for (const url of ['https://relay-staging.yoke.is/sign-in', 'https://app.yoke.is.evil.test/sign-in'])
      expect(await pageConfig(url), url).not.toHaveProperty('homeClient');
  });
  it('serves the page that connects GitHub, which comes back to itself and leads only to its own admin page', async () => {
    const connect = async (url: string) => {
      const page = await worker.fetch(new Request(url), live);
      const html = await page.text();
      expect(html).toContain('<title>Connect GitHub · Yoke</title>');
      return JSON.parse(/mountConnectGithub\(window\.Clerk, (\{.*?\})\);/.exec(html)![1]);
    };
    expect(await connect('https://yoke.is/sign-in/connect-github')).toMatchObject({ home: 'https://yoke.is/sign-in/connect-github', back: null });
    expect(await connect('https://yoke.is/sign-in/connect-github?from=admin')).toMatchObject({ home: 'https://yoke.is/sign-in/connect-github?from=admin', back: 'https://yoke.is/admin' });
    for (const from of ['https://evil.test', '//evil.test', 'admin/../x', 'Admin'])
      expect(await connect('https://yoke.is/sign-in/connect-github?from=' + encodeURIComponent(from))).toMatchObject({ home: 'https://yoke.is/sign-in/connect-github', back: null });
    expect((await worker.fetch(new Request('https://yoke.is/sign-in/connect-github', { method: 'POST' }), live)).status).toBe(405);
    expect(await (await worker.fetch(new Request('https://yoke.is/sign-in'), live)).text()).not.toContain('mountConnectGithub(window.Clerk');
  });
});
