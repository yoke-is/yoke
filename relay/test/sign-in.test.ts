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
  it('rejects incomplete or mismatched public configuration', () => {
    for (const value of [{}, { ...config, CLERK_ISSUER: 'http://evil.test' }, { ...config, CLERK_PUBLISHABLE_KEY: 'pk_test_' + btoa('other.test$').replace(/=+$/, '') }])
      expect(signInPage(value).status).toBe(503);
  });
});
