import { describe, expect, it } from 'vitest';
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
  it('rejects incomplete or mismatched public configuration', () => {
    for (const value of [{}, { ...config, CLERK_ISSUER: 'http://evil.test' }, { ...config, CLERK_PUBLISHABLE_KEY: 'pk_test_' + btoa('other.test$').replace(/=+$/, '') }])
      expect(signInPage(value).status).toBe(503);
  });
});
