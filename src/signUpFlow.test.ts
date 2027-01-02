// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { invitedTo } from '../relay/src/sign-in-client.js';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginEmail, resumeParam, resumeUrl, verifyEmail, ensureOrganization, errorCode, mountEmailPage, mountExistingSession, passProtectCheck, fitTurnstile, usableName } from '../relay/src/sign-in-client.js';
import { personName } from '../relay/src/text';

describe('hosted email sign-in', () => {
  it('sends a code for an existing account without creating another account', async () => {
    const prepareFirstFactor = vi.fn();
    const attempt = { supportedFirstFactors: [{ strategy: 'email_code', emailAddressId: 'email_test' }], prepareFirstFactor };
    const signup = vi.fn();
    const clerk = { client: { signIn: { create: vi.fn().mockResolvedValue(attempt) }, signUp: { create: signup } } };
    expect((await beginEmail(clerk, 'person@example.test')).kind).toBe('sign_in');
    expect(prepareFirstFactor).toHaveBeenCalledWith({ strategy: 'email_code', emailAddressId: 'email_test' });
    expect(signup).not.toHaveBeenCalled();
  });
  it('starts signup automatically only when Clerk says the email has no account', async () => {
    const prepareEmailAddressVerification = vi.fn();
    const signup = vi.fn().mockResolvedValue({ prepareEmailAddressVerification });
    const create = vi.fn().mockRejectedValue({ errors: [{ code: 'form_identifier_not_found' }] });
    const clerk = { client: { signIn: { create }, signUp: { create: signup } } };
    expect((await beginEmail(clerk, 'new@example.test')).kind).toBe('sign_up');
    expect(signup).toHaveBeenCalledWith({ emailAddress: 'new@example.test' });
    expect(prepareEmailAddressVerification).toHaveBeenCalledWith({ strategy: 'email_code' });
    create.mockRejectedValue({ errors: [{ code: 'rate_limited' }] }); signup.mockClear();
    await expect(beginEmail(clerk, 'new@example.test')).rejects.toBeDefined();
    expect(signup).not.toHaveBeenCalled();
  });
  it('verifies the correct challenge and does not activate a session itself', async () => {
    const first = vi.fn().mockResolvedValue({ status: 'complete', createdSessionId: 'session_test' });
    const signup = vi.fn().mockResolvedValue({ status: 'missing_requirements' });
    expect((await verifyEmail({ kind: 'sign_in', attempt: { attemptFirstFactor: first } }, '123456')).status).toBe('complete');
    expect(first).toHaveBeenCalledWith({ strategy: 'email_code', code: '123456' });
    await verifyEmail({ kind: 'sign_up', attempt: { attemptEmailAddressVerification: signup } }, '654321');
    expect(signup).toHaveBeenCalledWith({ code: '654321' });
  });
  it('resumes only the two exact web callbacks alongside the native clients', () => {
    const issuer = 'https://clerk.example.test';
    for (const target of ['https://app.yoke.is/oauth/callback', 'https://app-staging.yoke.is/oauth/callback']) {
      const link = (callback: string) => `${issuer}/oauth/authorize?client_id=desktop&response_type=code&redirect_uri=${encodeURIComponent(callback)}`;
      expect(resumeUrl(link(target), issuer, 'desktop')).toBe(link(target));
      for (const bad of [target.replace('yoke.is', 'yoke.is.evil.example'), target.replace('https:', 'http:'), target + '/', target + '?next=evil', target.replace('/oauth/callback', '/other')])
        expect(() => resumeUrl(link(bad), issuer, 'desktop')).toThrow('invalid_resume');
    }
  });
  it('resumes only the pinned native client on the configured Clerk issuer', () => {
    const good = 'https://clerk.example.test/oauth/authorize?client_id=desktop&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A50999%2Fcallback';
    expect(resumeUrl(good, 'https://clerk.example.test', 'desktop')).toBe(good);
    expect(resumeUrl(null, 'https://clerk.example.test', 'desktop')).toBeNull();
    for (const url of [good.replace('clerk.example.test', 'evil.test'), good.replace('desktop', 'other'), good.replace('/oauth/authorize', '/other'), good.replace('response_type=code', 'response_type=token')])
      expect(() => resumeUrl(url, 'https://clerk.example.test', 'desktop')).toThrow('invalid_resume');
  });
  it("resumes Clerk's own authorize redirects for the pinned client, on the issuer and its account portal", () => {
    const issuer = 'https://accepted-rattler-8017.clerk.accounts.dev';
    const query = '?client_id=desktop&redirect_uri=http%3A%2F%2F127.0.0.1%3A50999%2Fcallback&response_type=code&state=s';
    const immediate = `${issuer}/oauth/authorize-with-immediate-redirect${query}`;
    const consent = `https://accepted-rattler-8017.accounts.dev/oauth-consent?__clerk_db_jwt=dvb_x&${query.slice(1)}`;
    expect(resumeUrl(immediate, issuer, 'desktop')).toBe(immediate);
    expect(resumeUrl(consent, issuer, 'desktop')).toBe(consent);
    const authorize = `${issuer}/oauth/authorize${query}`;
    expect(resumeUrl(authorize, issuer, 'desktop')).toBe(authorize);
    const production = 'https://accounts.example.test/oauth-consent?client_id=desktop&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A50999%2Fcallback';
    expect(resumeUrl(production, 'https://clerk.example.test', 'desktop')).toBe(production);
  });
  it("resumes the iPhone app's sign-in, which shares the client and returns to its own URL scheme", () => {
    const issuer = 'https://accepted-rattler-8017.clerk.accounts.dev';
    const ios = `${issuer}/oauth/authorize?client_id=desktop&response_type=code&redirect_uri=is.yoke.ios%3A%2F%2Foauth%2Fcallback&state=s`;
    expect(resumeUrl(ios, issuer, 'desktop')).toBe(ios);
    // The last one, with a single slash, is a form Clerk won't register.
    for (const url of [ios.replace('is.yoke.ios', 'is.yoke.evil'), ios.replace('oauth%2Fcallback', 'other'), ios.replace('oauth%2Fcallback', 'evil.test%2Foauth%2Fcallback'), ios.replace('%3A%2F%2F', '%3A%2F')])
      expect(() => resumeUrl(url, issuer, 'desktop'), url).toThrow('invalid_resume');
  });
  it("resumes the iPhone app's sign-in back to the yoke.is address only it can claim, for the client it shares alone", () => {
    const issuer = 'https://clerk.yoke.is';
    const at = (client: string, redirect: string) => `${issuer}/oauth/authorize?client_id=${client}&response_type=code&redirect_uri=${encodeURIComponent(redirect)}`;
    const callback = 'https://yoke.is/signed-in/iphone';
    expect(resumeUrl(at('desktop', callback), issuer, 'desktop', 'mac', 'web')).toBe(at('desktop', callback));
    for (const client of ['mac', 'web']) expect(() => resumeUrl(at(client, callback), issuer, 'desktop', 'mac', 'web'), client).toThrow('invalid_resume');
    for (const other of ['http://yoke.is/signed-in/iphone', 'https://yoke.is/signed-in', 'https://yoke.is/signed-in/iphone/x', 'https://yoke.is/signed-in/iphone?next=x', 'https://yoke.is:444/signed-in/iphone', 'https://yoke.is.evil.test/signed-in/iphone', 'https://app.yoke.is/signed-in/iphone'])
      expect(() => resumeUrl(at('desktop', other), issuer, 'desktop', 'mac', 'web'), other).toThrow('invalid_resume');
  });
  it("resumes the page address the iPhone app opens for every sign-in", () => {
    // The address src-tauri-ios/src/auth.rs's every_sign_in_opens_the_relays_sign_in_page_first builds.
    const page = new URL('https://yoke.is/sign-in?resume=https%3A%2F%2Fclerk.yoke.is%2Foauth%2Fauthorize%3Fresponse_type%3Dcode%26client_id%3Dabc%26redirect_uri%3Dis.yoke.ios%253A%252F%252Foauth%252Fcallback%26scope%3Dopenid%2520profile%2520email%2520offline_access%2520user%253Aorg%253Aread%26code_challenge%3DxTYRBLTDt1gS3-rw_3FBVafZ0iNg9bZYBbG8fRPvkEs%26code_challenge_method%3DS256%26state%3Dstate-1');
    const authorize = 'https://clerk.yoke.is/oauth/authorize?response_type=code&client_id=abc&redirect_uri=is.yoke.ios%3A%2F%2Foauth%2Fcallback&scope=openid%20profile%20email%20offline_access%20user%3Aorg%3Aread&code_challenge=xTYRBLTDt1gS3-rw_3FBVafZ0iNg9bZYBbG8fRPvkEs&code_challenge_method=S256&state=state-1';
    expect(resumeUrl(resumeParam(page.search), 'https://clerk.yoke.is', 'abc', 'mac')).toBe(authorize);
  });
  it('resumes the redirect each app that shares the client id actually sends', () => {
    // Read from the apps' own source, so a changed redirect fails here instead of at sign-in.
    const source = (path: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', path), 'utf8');
    const phone = source('src-tauri-ios/src/auth.rs');
    const ios = /Callback::Scheme => "([^"]+)"/.exec(phone)?.[1], claimed = /Callback::Https => "([^"]+)"/.exec(phone)?.[1];
    const desktop = /let redirect = format!\("([^"]+)"\);/.exec(source('src-tauri/src/auth.rs'))?.[1]?.replace('{port}', '50999');
    expect([ios, claimed, desktop]).toEqual(['is.yoke.ios://oauth/callback', 'https://yoke.is/signed-in/iphone', 'http://127.0.0.1:50999/callback']);
    const issuer = 'https://accepted-rattler-8017.clerk.accounts.dev';
    for (const redirect of [ios!, claimed!, desktop!]) {
      const url = `${issuer}/oauth/authorize?client_id=desktop&response_type=code&redirect_uri=${encodeURIComponent(redirect)}`;
      expect(resumeUrl(url, issuer, 'desktop'), redirect).toBe(url);
    }
  });
  it("resumes the Mac app's own client, which returns only to the Mac's loopback listener", () => {
    const issuer = 'https://accepted-rattler-8017.clerk.accounts.dev';
    const at = (client: string, redirect: string) => `${issuer}/oauth/authorize?client_id=${client}&response_type=code&redirect_uri=${encodeURIComponent(redirect)}`;
    const mac = at('mac', 'http://127.0.0.1:50999/callback');
    expect(resumeUrl(mac, issuer, 'desktop', 'mac')).toBe(mac);
    expect(resumeUrl(at('desktop', 'is.yoke.ios://oauth/callback'), issuer, 'desktop', 'mac')).toBe(at('desktop', 'is.yoke.ios://oauth/callback'));
    for (const url of [at('mac', 'is.yoke.ios://oauth/callback'), at('mac', 'https://app.yoke.is/oauth/callback'), mac.replace('client_id=mac', 'client_id=mac&client_id=desktop')])
      expect(() => resumeUrl(url, issuer, 'desktop', 'mac'), url).toThrow('invalid_resume');
    // Until the page is told the Mac client, its authorizations are refused like any other client's.
    expect(() => resumeUrl(mac, issuer, 'desktop')).toThrow('invalid_resume');
    expect(() => resumeUrl(mac, issuer, 'desktop', '')).toThrow('invalid_resume');
    // A Mac client set to the shared client's id doesn't narrow the shared client's redirects.
    expect(resumeUrl(at('desktop', 'is.yoke.ios://oauth/callback'), issuer, 'desktop', 'desktop')).toBe(at('desktop', 'is.yoke.ios://oauth/callback'));
  });
  it("resumes Clerk's /oauth/authorize/continue, where a client with its consent screen off comes back from", () => {
    const issuer = 'https://accepted-rattler-8017.clerk.accounts.dev';
    const at = (client: string, redirect: string) => `${issuer}/oauth/authorize/continue?client_id=${client}&response_type=code&redirect_uri=${encodeURIComponent(redirect)}`;
    for (const [client, redirect] of [['mac', 'http://127.0.0.1:50999/callback'], ['desktop', 'is.yoke.ios://oauth/callback'], ['web', 'https://app.yoke.is/oauth/callback']])
      expect(resumeUrl(at(client, redirect), issuer, 'desktop', 'mac', 'web')).toBe(at(client, redirect));
    expect(() => resumeUrl(at('mac', 'https://app.yoke.is/oauth/callback'), issuer, 'desktop', 'mac', 'web')).toThrow('invalid_resume');
    expect(() => resumeUrl(at('other', 'http://127.0.0.1:50999/callback'), issuer, 'desktop', 'mac', 'web')).toThrow('invalid_resume');
    expect(() => resumeUrl(at('mac', 'http://127.0.0.1:50999/callback').replace(issuer, 'https://accepted-rattler-8017.accounts.dev'), issuer, 'desktop', 'mac')).toThrow('invalid_resume');
  });
  it("resumes the web app's own client only back to the web app's callbacks, and only once the page is told it", () => {
    const issuer = 'https://clerk.yoke.is';
    const at = (client: string, redirect: string) => `${issuer}/oauth/authorize?client_id=${client}&response_type=code&redirect_uri=${encodeURIComponent(redirect)}`;
    for (const redirect of ['https://app.yoke.is/oauth/callback', 'https://app-staging.yoke.is/oauth/callback'])
      expect(resumeUrl(at('web', redirect), issuer, 'desktop', 'mac', 'web')).toBe(at('web', redirect));
    for (const redirect of ['http://127.0.0.1:50999/callback', 'is.yoke.ios://oauth/callback'])
      expect(() => resumeUrl(at('web', redirect), issuer, 'desktop', 'mac', 'web'), redirect).toThrow('invalid_resume');
    expect(() => resumeUrl(at('web', 'https://app.yoke.is/oauth/callback'), issuer, 'desktop', 'mac')).toThrow('invalid_resume');
  });
  it('refuses every other resume target, so the page is not an open redirect', () => {
    const issuer = 'https://accepted-rattler-8017.clerk.accounts.dev';
    const consent = 'https://accepted-rattler-8017.accounts.dev/oauth-consent?client_id=desktop&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A50999%2Fcallback';
    const immediate = `${issuer}/oauth/authorize-with-immediate-redirect?client_id=desktop&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A50999%2Fcallback`;
    for (const url of [
      consent.replace('accepted-rattler-8017.accounts.dev', 'other-app-1234.accounts.dev'),
      consent.replace('accepted-rattler-8017.accounts.dev', 'accepted-rattler-8017.accounts.dev.evil.test'),
      consent.replace('accepted-rattler-8017.accounts.dev', 'accepted-rattler-8017.accounts.dev:8443'),
      consent.replace('https://', 'http://'),
      consent.replace('https://', 'https://user@'),
      consent.replace('/oauth-consent', '/oauth-consent/'),
      consent.replace('/oauth-consent', '/sign-in'),
      consent.replace('client_id=desktop', 'client_id=other'),
      consent.replace('client_id=desktop', 'client_id=desktop&client_id=other'),
      consent.replace('&response_type=code', ''),
      consent.replace(/^https:\/\/[^/]+/, issuer),
      immediate.replace(issuer, 'https://accepted-rattler-8017.accounts.dev'),
      immediate.replace('client_id=desktop', 'client_id=other'),
      immediate.replace('/oauth/authorize-with-immediate-redirect', '/oauth/end_session'),
      consent.replace(/&redirect_uri=[^&]*/, ''),
      immediate.replace(/&redirect_uri=[^&]*/, ''),
      ...[consent, immediate, `${issuer}/oauth/authorize?client_id=desktop&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A50999%2Fcallback`].flatMap((target) => [
        target.replace('127.0.0.1', 'evil.test'),
        target.replace('127.0.0.1', 'localhost'),
        target.replace('http%3A%2F%2F127.0.0.1', 'https%3A%2F%2F127.0.0.1'),
        target.replace('%2Fcallback', '%2Fother'),
        target.replace('%2Fcallback', '%2Fcallback%3Fnext%3Dhttps%3A%2F%2Fevil.test'),
        target.replace('%3A50999', ''),
        target.replace('%3A50999', '%3A0'),
        target.replace('%3A50999', '%3A050999'),
        target.replace('%3A50999', '%3A99999'),
        target.replace('127.0.0.1%3A50999', 'user%40127.0.0.1%3A50999'),
        target + '&redirect_uri=http%3A%2F%2Fevil.test%2Fcallback',
      ]),
      consent + '&redirect_url=https%3A%2F%2Fevil.test%2F',
      '/oauth/authorize?client_id=desktop&response_type=code',
      'javascript:alert(1)//?client_id=desktop&response_type=code',
    ]) expect(() => resumeUrl(url, issuer, 'desktop'), url).toThrow('invalid_resume');
    // With no configured client, even a URL whose client_id matches that empty value is refused.
    const unset = consent.replace('client_id=desktop', 'client_id=');
    expect(() => resumeUrl(unset, issuer, '')).toThrow('invalid_resume');
    // An issuer that is neither a Clerk development host nor clerk.<domain> has no account portal to trust.
    expect(() => resumeUrl('https://accounts.example.test/oauth-consent?client_id=desktop&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A50999%2Fcallback', 'https://auth.example.test', 'desktop')).toThrow('invalid_resume');
  });
  it('reads the authorization to resume from resume, which a development Clerk instance leaves alone', () => {
    const a = encodeURIComponent('https://clerk.example.test/oauth/authorize?client_id=desktop&response_type=code');
    expect(resumeParam(`?resume=${a}`)).toBe(decodeURIComponent(a));
    expect(resumeParam(`?resume=${a}&redirect_url=x`)).toBe(decodeURIComponent(a));
    expect(resumeParam(`?redirect_url=${a}`)).toBe(decodeURIComponent(a));
    expect(resumeParam('')).toBeNull();
  });
});

describe('automatic first project organization', () => {
  it('creates the first organization and activates it before returning to OAuth', async () => {
    const createOrganization = vi.fn().mockResolvedValue({ id: 'org_first' });
    const setActive = vi.fn();
    const clerk = { user: { getOrganizationMemberships: vi.fn().mockResolvedValue({ data: [] }) }, createOrganization, setActive };
    expect(await ensureOrganization(clerk)).toBe('org_first');
    expect(createOrganization).toHaveBeenCalledWith({ name: 'Yoke project' });
    expect(setActive).toHaveBeenCalledWith({ organization: 'org_first' });
  });
  it('reuses an existing membership without creating another organization', async () => {
    const createOrganization = vi.fn(), setActive = vi.fn();
    const clerk = { user: { getOrganizationMemberships: vi.fn().mockResolvedValue({ data: [{ organization: { id: 'org_existing' } }] }) }, createOrganization, setActive };
    expect(await ensureOrganization(clerk)).toBe('org_existing');
    expect(createOrganization).not.toHaveBeenCalled();
    expect(setActive).toHaveBeenCalledWith({ organization: 'org_existing' });
  });
  // Two tabs can each find no membership and each make a first organization.
  const own = (id: string, at: number, extra: Record<string, unknown> = {}) =>
    ({ role: 'org:admin', organization: { id, name: 'Yoke project', createdAt: new Date(at), ...extra } });
  const racing = (made: Record<string, unknown>, after: unknown[]) => {
    const getOrganizationMemberships = vi.fn().mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: after });
    return { user: { getOrganizationMemberships }, createOrganization: vi.fn().mockResolvedValue(made), setActive: vi.fn() };
  };
  it('takes back its own new organization when another tab made one first, and uses the oldest', async () => {
    const mine = { id: 'org_mine', destroy: vi.fn().mockResolvedValue(undefined) };
    const clerk = racing(mine, [own('org_mine', 2000), own('org_other', 1000)]);
    expect(await ensureOrganization(clerk)).toBe('org_other');
    expect(mine.destroy).toHaveBeenCalledTimes(1);
    expect(clerk.setActive).toHaveBeenCalledWith({ organization: 'org_other' });
  });
  it('keeps its own new organization when it is the oldest', async () => {
    const mine = { id: 'org_mine', destroy: vi.fn() };
    const clerk = racing(mine, [own('org_other', 2000), own('org_mine', 1000)]);
    expect(await ensureOrganization(clerk)).toBe('org_mine');
    expect(mine.destroy).not.toHaveBeenCalled();
    expect(clerk.setActive).toHaveBeenCalledWith({ organization: 'org_mine' });
  });
  it('breaks a creation-time tie by id, so both tabs pick the same one', async () => {
    const a = { id: 'org_a', destroy: vi.fn() }, b = { id: 'org_b', destroy: vi.fn().mockResolvedValue(undefined) };
    const after = [own('org_b', 1000), own('org_a', 1000)];
    expect(await ensureOrganization(racing(a, after))).toBe('org_a');
    expect(await ensureOrganization(racing(b, after))).toBe('org_a');
    expect(a.destroy).not.toHaveBeenCalled(); expect(b.destroy).toHaveBeenCalledTimes(1);
  });
  it('breaks a tie by plain code-point order, as the relay does, in any locale', async () => {
    for (const [after, first] of [[[own('org_2aB', 1000), own('org_2Ab', 1000)], 'org_2Ab'], [[own('org_b', 1000), own('org_aa', 1000)], 'org_aa']] as const) {
      const mine = { id: 'org_mine', destroy: vi.fn() };
      expect(await ensureOrganization(racing(mine, [...after, own('org_mine', 2000)]))).toBe(first);
    }
  });
  it('only weighs Yoke-made organizations the person runs, and still goes on if the take-back fails', async () => {
    const mine = { id: 'org_mine', destroy: vi.fn().mockRejectedValue(new Error('forbidden')) };
    const theirs = { role: 'org:member', organization: { id: 'org_company', name: 'Yoke project', createdAt: new Date(10) } };
    const renamed = own('org_renamed', 20, { name: 'Acme' });
    const clerk = racing(mine, [theirs, renamed, own('org_mine', 3000), own('org_other', 1000)]);
    expect(await ensureOrganization(clerk)).toBe('org_other');
    expect(mine.destroy).toHaveBeenCalledTimes(1);
    expect(clerk.setActive).toHaveBeenCalledWith({ organization: 'org_other' });
  });
  it('goes on with its new organization when the reread fails or does not list it yet', async () => {
    const mine = { id: 'org_mine', destroy: vi.fn() };
    const failing = { user: { getOrganizationMemberships: vi.fn().mockResolvedValueOnce({ data: [] }).mockRejectedValueOnce(new Error('rate limited')) },
      createOrganization: vi.fn().mockResolvedValue(mine), setActive: vi.fn() };
    expect(await ensureOrganization(failing)).toBe('org_mine');
    expect(failing.setActive).toHaveBeenCalledWith({ organization: 'org_mine' });
    expect(await ensureOrganization(racing(mine, []))).toBe('org_mine');
    expect(mine.destroy).not.toHaveBeenCalled();
  });
  it('names the first organization as the relay does, so each recognizes the other\'s', async () => {
    // Read from the relay's source: importing it here would typecheck Worker-only code.
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'relay/src/clerk.ts'), 'utf8');
    const OWN_ORG_NAME = source.match(/export const OWN_ORG_NAME = "([^"]+)";/)?.[1];
    expect(OWN_ORG_NAME).toBeTruthy();
    const clerk = racing({ id: 'org_first' }, []);
    await ensureOrganization(clerk);
    expect(clerk.createOrganization).toHaveBeenCalledWith({ name: OWN_ORG_NAME });
  });
  it('fails closed instead of returning to OAuth if organization preparation fails', async () => {
    const clerk = { user: { getOrganizationMemberships: vi.fn().mockRejectedValue(new Error('unavailable')) }, createOrganization: vi.fn(), setActive: vi.fn() };
    await expect(ensureOrganization(clerk)).rejects.toThrow('unavailable');
    expect(clerk.createOrganization).not.toHaveBeenCalled(); expect(clerk.setActive).not.toHaveBeenCalled();
  });
});

it('lets OAuth consent choose when multiple memberships have no active organization', async () => {
  const clerk = { user: { getOrganizationMemberships: vi.fn().mockResolvedValue({ data: [{organization:{id:'org_a'}},{organization:{id:'org_b'}}] }) }, createOrganization: vi.fn(), setActive: vi.fn() };
  expect(await ensureOrganization(clerk)).toBeUndefined();
  expect(clerk.createOrganization).not.toHaveBeenCalled(); expect(clerk.setActive).not.toHaveBeenCalled();
});

describe('which way the page opens', () => {
  const page = '<h1></h1><p role="alert"></p><form><input type="email" name="email" required><button type="submit">Sign up</button></form><a class="switch" href="#">or log in</a>';
  const config = { issuer: 'https://clerk.example.test', client: 'desktop', home: 'https://yoke.is/' };
  afterEach(() => { location.hash = ''; });
  it('opens on Log in for a link that says #log-in, and on Sign up otherwise', () => {
    for (const [hash, button, toggle] of [['#log-in', 'Log in', 'or sign up'], ['', 'Sign up', 'or log in']]) {
      location.hash = hash;
      document.body.innerHTML = page;
      mountEmailPage({ client: {} } as any, config);
      expect([document.querySelector('button')!.textContent, document.querySelector('.switch')!.textContent], hash).toEqual([button, toggle]);
      expect(location.hash, 'read once, so a reload opens on Sign up').toBe('');
    }
    document.querySelector<HTMLAnchorElement>('.switch')!.click();
    expect(document.querySelector('button')!.textContent).toBe('Log in');
  });
  it('names the project an invite is for, and says either way in works', async () => {
    const said = () => { const line = document.querySelector<HTMLElement>('.invited')!; return line.hidden ? null : line.textContent; };
    const invited = page.replace('</h1>', '</h1><p class="invited" hidden></p>');
    const attempt = { supportedFirstFactors: [{ strategy: 'email_code', emailAddressId: 'e' }], prepareFirstFactor: vi.fn() };
    const open = (hash: string) => { location.hash = hash; document.body.innerHTML = invited; mountEmailPage({ client: { signIn: { create: vi.fn().mockResolvedValue(attempt) } } } as any, config); };
    open("#invited=Dana's%20Garden");
    expect(said()).toBe("You're invited to Dana's Garden. Sign up or log in to join: use your email address, whether or not you have an account.");
    // On the code step the email address is behind them.
    document.querySelector<HTMLInputElement>('input')!.value = 'dana@example.test';
    document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector('input[name="code"]')).not.toBeNull());
    expect(said()).toBeNull();
    open('');
    expect(said()).toBeNull();
    // Pressing Log in on the way here still opens on Log in, and a reload keeps the invite's words.
    open('#log-in&invited=Garden');
    expect([document.querySelector('button')!.textContent, said()?.slice(0, 26), location.hash]).toEqual(['Log in', "You're invited to Garden. ", '#invited=Garden']);
    // The page that connects GitHub opens on Log in, and joins nothing.
    location.hash = '#invited=Garden';
    document.body.innerHTML = invited;
    mountEmailPage({ client: {} } as any, { ...config, back: null });
    expect([document.querySelector('h1')!.textContent, said()]).toEqual(['Log in to connect GitHub', null]);
    location.hash = '#invited=';
    document.body.innerHTML = invited;
    mountExistingSession({ user: { firstName: 'Sam' }, session: { id: 's' } }, config);
    expect(said()).toBe("You're invited to a project. Continue to join it with this account.");
  });
  it('shows an invite\'s name as plain words, whatever the address holds', () => {
    expect(invitedTo('#log-in')).toBeNull();
    expect(invitedTo('#invited=%E0%A4%A')).toBe('');
    for (const unseen of ['%E2%80%8B', '%E2%80%8D', '%C2%AD%20%E2%81%A0', '%EF%B8%8F', '%E3%85%A4', '%E2%A0%80', `${'%E2%80%8B'.repeat(60)}Garden`]) expect(invitedTo(`#invited=${unseen}`), unseen).toBe('');
    expect(invitedTo(`#invited=${encodeURIComponent('Gar\u202eden\n')}`)).toBe('Garden');
    expect(invitedTo(`#invited=${encodeURIComponent('👨‍👩‍👧 می‌خواهم')}`)).toBe('👨‍👩‍👧 می‌خواهم');
    expect(invitedTo(`#invited=${'x'.repeat(70)}`)).toBe(`${'x'.repeat(60)}…`);
    location.hash = `#invited=${encodeURIComponent('<b>Bold</b>')}`;
    document.body.innerHTML = page.replace('</h1>', '</h1><p class="invited" hidden></p>');
    mountEmailPage({ client: {} } as any, config);
    expect(document.querySelector('.invited b')!.innerHTML).toBe('&lt;b&gt;Bold&lt;/b&gt;');
  });
  it('heads the page Log in for someone who pressed Log in, and goes back to the plain heading on Sign up', () => {
    location.hash = '#log-in';
    document.body.innerHTML = page.replace('<h1></h1>', '<h1>Sign up or log in</h1>');
    mountEmailPage({ client: {} } as any, config);
    expect(document.querySelector('h1')!.textContent).toBe('Log in');
    document.querySelector<HTMLAnchorElement>('.switch')!.click();
    expect(document.querySelector('h1')!.textContent).toBe('Sign up or log in');
    document.querySelector<HTMLAnchorElement>('.switch')!.click();
    expect(document.querySelector('h1')!.textContent).toBe('Log in');
  });
});

describe('error reporting', () => {
  it("reports Clerk's error code, or one of the page's own codes, and never a response body", () => {
    expect(errorCode({ errors: [{ code: 'action_blocked', message: 'This app uses an outdated version', longMessage: 'person@example.test' }] })).toBe('action_blocked');
    expect(errorCode(new Error('invalid_resume'))).toBe('invalid_resume');
    expect(errorCode(new Error('Failed to fetch https://example.test/?email=person@example.test'))).toBe('unknown');
    expect(errorCode({ errors: [{ code: 'person@example.test' }] })).toBe('unknown');
    expect(errorCode(undefined)).toBe('unknown');
  });
  it('logs the code when a code cannot be sent, so a blocked SDK is visible in the console', async () => {
    document.body.innerHTML = '<h1></h1><p role="alert"></p><form><input type="email" name="email" required value="person@example.test"><button type="submit">Sign up</button></form><a class="switch" href="#">or log in</a>';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const create = vi.fn().mockRejectedValue({ errors: [{ code: 'action_blocked', longMessage: 'body person@example.test' }] });
    mountEmailPage({ client: { signIn: { create }, signUp: { create: vi.fn() } } }, { issuer: 'https://clerk.example.test', client: 'desktop', home: 'https://yoke.is/' });
    document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(warn.mock.calls.flat().join(' ')).toContain('action_blocked');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('person@example.test');
    expect(document.querySelector('[role="alert"]')!.textContent).not.toBe('');
    warn.mockRestore();
  });
  it('says sign-in is unavailable when Clerk blocks the page, and blames the email only for an email error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const alertFor = async (code: string) => {
      document.body.innerHTML = '<h1></h1><p role="alert"></p><form><input type="email" name="email" required value="person@example.test"><button type="submit">Sign up</button></form><a class="switch" href="#">or log in</a>';
      const create = vi.fn().mockRejectedValue({ errors: [{ code }] });
      mountEmailPage({ client: { signIn: { create }, signUp: { create: vi.fn() } } }, { issuer: 'https://clerk.example.test', client: 'desktop', home: 'https://yoke.is/' });
      document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      const alert = document.querySelector('[role="alert"]')!;
      await vi.waitFor(() => expect(alert.textContent).not.toBe(''));
      return alert.textContent;
    };
    expect(await alertFor('action_blocked')).toBe('Sign-in is unavailable right now. Try again shortly.');
    expect(await alertFor('form_param_format_invalid')).toBe('Could not send a code. Check your email address and try again.');
    warn.mockRestore();
  });
});

describe("Clerk's bot protection check", () => {
  const check = { sdkUrl: 'https://specter.protect.clerk.com/ins_x/speed-bump/v1.js', token: 'challenge', uiHints: { theme: 'light' } };
  it('runs the challenge script Clerk names and submits its proof', async () => {
    const container = document.createElement('div');
    const run = vi.fn().mockResolvedValue('proof');
    const load = vi.fn().mockResolvedValue({ default: run });
    const resolved = { status: 'complete' };
    const submitProtectCheck = vi.fn().mockResolvedValue(resolved);
    expect(await passProtectCheck({ protectCheck: check, submitProtectCheck }, container, load)).toBe(resolved);
    expect(load).toHaveBeenCalledWith(check.sdkUrl);
    expect(run).toHaveBeenCalledWith(container, expect.objectContaining({ token: 'challenge', uiHints: { theme: 'light' } }));
    expect(submitProtectCheck).toHaveBeenCalledWith({ proofToken: 'proof' });
  });
  it('leaves a resource without a check alone and loads nothing from anywhere but Clerk protect over https', async () => {
    const load = vi.fn();
    const plain = { status: 'complete' };
    expect(await passProtectCheck(plain, document.createElement('div'), load)).toBe(plain);
    for (const sdkUrl of ['https://specter.protect.clerk.com:8443/v1.js', 'https://evil.test/speed-bump/v1.js', 'http://specter.protect.clerk.com/v1.js', 'https://protect.clerk.com.evil.test/v1.js', 'https://user@specter.protect.clerk.com/v1.js', 'not a url'])
      await expect(passProtectCheck({ protectCheck: { ...check, sdkUrl }, submitProtectCheck: vi.fn() }, document.createElement('div'), load)).rejects.toThrow('protect_check_invalid_sdk_url');
    expect(load).not.toHaveBeenCalled();
  });
  it('removes the challenge widget whether it passes or fails, and refuses to run it without a place to show it', async () => {
    const container = document.createElement('div');
    const showing = vi.fn(async (el) => { el.append(document.createElement('iframe')); return 'proof'; });
    await passProtectCheck({ protectCheck: check, submitProtectCheck: vi.fn().mockResolvedValue({}) }, container, vi.fn().mockResolvedValue({ default: showing }));
    expect(container.childElementCount).toBe(0);
    const failing = vi.fn(async (el) => { el.append(document.createElement('iframe')); throw new Error('challenge failed'); });
    await expect(passProtectCheck({ protectCheck: check, submitProtectCheck: vi.fn() }, container, vi.fn().mockResolvedValue({ default: failing }))).rejects.toThrow();
    expect(container.childElementCount).toBe(0);
    const load = vi.fn();
    await expect(passProtectCheck({ protectCheck: check, submitProtectCheck: vi.fn() }, null, load)).rejects.toThrow('protect_check_no_container');
    expect(load).not.toHaveBeenCalled();
  });
  it('spaces the challenge from the form only while it shows', async () => {
    const container = document.createElement('div');
    let seen: boolean[] = [];
    const run = vi.fn(async (el: HTMLElement, { setWidgetVisible }: { setWidgetVisible: (v: boolean) => void }) => {
      setWidgetVisible(true); seen.push(el.classList.contains('showing'));
      setWidgetVisible(false); seen.push(el.classList.contains('showing'));
      setWidgetVisible(true); return 'proof';
    });
    await passProtectCheck({ protectCheck: check, submitProtectCheck: vi.fn().mockResolvedValue({}) }, container, vi.fn().mockResolvedValue({ default: run }));
    expect(seen).toEqual([true, false]);
    expect(container.classList.contains('showing')).toBe(false);
  });
  it("renders Turnstile at its flexible size unless the caller names one, wrapping it once", () => {
    const render = vi.fn().mockReturnValue('w1');
    const turnstile: any = { render };
    expect(fitTurnstile(fitTurnstile(turnstile))).toBe(turnstile);
    expect(turnstile.render('el', { sitekey: 'k', appearance: 'interaction-only' })).toBe('w1');
    expect(render).toHaveBeenLastCalledWith('el', { size: 'flexible', sitekey: 'k', appearance: 'interaction-only' });
    turnstile.render('el', { size: 'compact' });
    expect(render).toHaveBeenLastCalledWith('el', { size: 'compact' });
    expect(render).toHaveBeenCalledTimes(2);
    expect(fitTurnstile(undefined)).toBeUndefined();
  });
  it('passes the check Clerk puts on a sign-in before sending the code', async () => {
    const prepareFirstFactor = vi.fn();
    const checked = { supportedFirstFactors: [{ strategy: 'email_code', emailAddressId: 'email_test' }], prepareFirstFactor };
    const create = vi.fn().mockResolvedValue({ status: 'needs_protect_check', protectCheck: check, submitProtectCheck: vi.fn().mockResolvedValue(checked) });
    const load = vi.fn().mockResolvedValue({ default: vi.fn().mockResolvedValue('proof') });
    const flow = await beginEmail({ client: { signIn: { create }, signUp: { create: vi.fn() } } }, 'person@example.test', { container: document.createElement('div'), load });
    expect(flow).toMatchObject({ kind: 'sign_in', attempt: checked });
    expect(prepareFirstFactor).toHaveBeenCalledWith({ strategy: 'email_code', emailAddressId: 'email_test' });
  });
  it('does not fall back to sign-up when the sign-in check itself fails', async () => {
    const signup = vi.fn();
    const failure = { errors: [{ code: 'form_identifier_not_found' }] };
    const create = vi.fn().mockResolvedValue({ protectCheck: check, submitProtectCheck: vi.fn().mockRejectedValue(failure) });
    const load = vi.fn().mockResolvedValue({ default: vi.fn().mockResolvedValue('proof') });
    await expect(beginEmail({ client: { signIn: { create }, signUp: { create: signup } } }, 'person@example.test', { container: document.createElement('div'), load })).rejects.toBe(failure);
    expect(signup).not.toHaveBeenCalled();
  });
  it('passes the check during sign-up verification before deciding what is still missing', async () => {
    const resolved = { status: 'complete', createdSessionId: 'session_test' };
    const pending = { status: 'missing_requirements', missingFields: ['protect_check'], protectCheck: check, submitProtectCheck: vi.fn().mockResolvedValue(resolved) };
    const load = vi.fn().mockResolvedValue({ default: vi.fn().mockResolvedValue('proof') });
    const attempt = { attemptEmailAddressVerification: vi.fn().mockResolvedValue(pending) };
    expect(await verifyEmail({ kind: 'sign_up', attempt }, '424242', { container: document.createElement('div'), load })).toBe(resolved);
  });
  it('passes the check Clerk puts on a new sign-up before asking for a code', async () => {
    const prepareEmailAddressVerification = vi.fn();
    const checked = { prepareEmailAddressVerification };
    const signup = vi.fn().mockResolvedValue({ protectCheck: check, submitProtectCheck: vi.fn().mockResolvedValue(checked) });
    const clerk = { client: { signIn: { create: vi.fn().mockRejectedValue({ errors: [{ code: 'form_identifier_not_found' }] }) }, signUp: { create: signup } } };
    const load = vi.fn().mockResolvedValue({ default: vi.fn().mockResolvedValue('proof') });
    const flow = await beginEmail(clerk, 'new@example.test', { container: document.createElement('div'), load });
    expect(flow.attempt).toBe(checked);
    expect(prepareEmailAddressVerification).toHaveBeenCalled();
  });
});

describe('continuing a sign-in made on this page', () => {
  const config = { issuer: 'https://clerk.example.test', client: 'desktop', home: 'https://yoke.is/' };
  const page = '<h1></h1><p role="alert"></p><form><input type="email" name="email" required value="new@example.test"><button type="submit">Sign up</button></form><a class="switch" href="#">or log in</a>';
  const signedIn = (orgs: unknown[] = [{ organization: { id: 'org_1' } }]) => {
    const clerk: any = {
      session: { id: 'sess_1' },
      user: { firstName: null, fullName: null, username: 'newcomer', primaryEmailAddress: { emailAddress: 'new@example.test' }, getOrganizationMemberships: vi.fn().mockResolvedValue({ data: orgs }) },
      organization: null,
      setActive: vi.fn(async ({ organization }: { organization?: string }) => { if (organization) clerk.organization = { id: organization }; }),
      createOrganization: vi.fn().mockResolvedValue({ id: 'org_new' }),
      redirectWithAuth: vi.fn(),
    };
    return clerk;
  };
  const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  beforeEach(() => { sessionStorage.clear(); document.body.innerHTML = page; document.documentElement.classList.remove('resuming'); });
  const resuming = () => document.documentElement.classList.contains('resuming');

  it('keeps "Signing you in…" up while it goes straight on, and shows the page when it asks or fails', async () => {
    const clerk = signedIn();
    sessionStorage.setItem('yoke-sign-in-continue', JSON.stringify({ session: 'sess_1', client: 'home:https://yoke.is/', at: Date.now() }));
    document.documentElement.classList.add('resuming');
    mountExistingSession(clerk, config);
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
    expect(resuming()).toBe(true);

    document.body.innerHTML = page;
    mountExistingSession(clerk, config);
    expect(resuming()).toBe(false);

    const failing = signedIn();
    failing.redirectWithAuth = vi.fn().mockRejectedValue(new Error('network'));
    sessionStorage.setItem('yoke-sign-in-continue', JSON.stringify({ session: 'sess_1', client: 'home:https://yoke.is/', at: Date.now() }));
    document.body.innerHTML = page; document.documentElement.classList.add('resuming');
    mountExistingSession(failing, config);
    await vi.waitFor(() => expect(resuming()).toBe(false));
    expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/Could not prepare project access/);

    document.documentElement.classList.add('resuming');
    mountEmailPage({ client: {} } as any, config);
    expect(resuming()).toBe(false);
  });

  it('goes straight on when Clerk brings the person back right after their code', async () => {
    const clerk = signedIn();
    clerk.client = { signIn: { create: vi.fn().mockResolvedValue({ supportedFirstFactors: [{ strategy: 'email_code', emailAddressId: 'e' }], prepareFirstFactor: vi.fn(), attemptFirstFactor: vi.fn().mockResolvedValue({ status: 'complete', createdSessionId: 'sess_1' }) }) } };
    mountEmailPage(clerk, config);
    submit(); await vi.waitFor(() => expect(document.querySelector('input[name="code"]')).not.toBeNull());
    (document.querySelector('input[name="code"]') as HTMLInputElement).value = '424242';
    submit(); await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));

    // Clerk sends the browser back to this page with the same session: no second "Continue as".
    document.body.innerHTML = page;
    mountExistingSession(clerk, config);
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(2));
  });

  it('continues once after creating the organization, instead of asking twice', async () => {
    const clerk = signedIn([]);
    mountExistingSession(clerk, config);
    await Promise.resolve();
    expect(clerk.redirectWithAuth).not.toHaveBeenCalled();
    submit(); await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
    expect(clerk.createOrganization).toHaveBeenCalledWith({ name: 'Yoke project' });

    document.body.innerHTML = page;
    mountExistingSession(clerk, config);
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(2));
    // Only once per press: a further bounce shows the screen again rather than looping.
    document.body.innerHTML = page;
    mountExistingSession(clerk, config);
    await new Promise((r) => setTimeout(r, 0));
    expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(2);
  });

  it("asks first for a session this page didn't just start, and names it by email when there is no name", async () => {
    const clerk = signedIn();
    sessionStorage.setItem('yoke-sign-in-continue', JSON.stringify({ session: 'sess_other', client: 'home:https://yoke.is/', at: Date.now() }));
    mountExistingSession(clerk, config);
    await new Promise((r) => setTimeout(r, 0));
    expect(clerk.redirectWithAuth).not.toHaveBeenCalled();
    expect(document.querySelector('h1')!.textContent).toBe('Continue as new@example.test');
  });

  it('reloads after signing out for a different account, so the page reopens the way its address says', async () => {
    const reload = vi.spyOn(location, 'reload').mockImplementation(() => {});
    try {
      for (const hash of ['#log-in', '']) for (const sessions of [1, 0]) {
        const at = `${hash || 'no mark'}, ${sessions} sessions`;
        location.hash = hash; document.body.innerHTML = page; reload.mockClear();
        const clerk = signedIn();
        // As Clerk's own: it returns at once with no session left, and a callback replaces its redirect.
        let signedOut = false;
        clerk.signOut = vi.fn(async (done: unknown) => {
          if (sessions) { await Promise.resolve(); signedOut = true; if (typeof done === 'function') await done(); }
        });
        reload.mockImplementation(() => { expect(signedOut, at).toBe(sessions === 1); });
        mountExistingSession(clerk, config);
        document.querySelector<HTMLAnchorElement>('.switch')!.click();
        await new Promise((r) => setTimeout(r, 0));
        expect(reload, at).toHaveBeenCalledTimes(1);
        expect(clerk.signOut, at).toHaveBeenCalledWith(expect.any(Function));
        expect(location.hash, at).toBe(hash);
        expect(document.querySelector('[role="alert"]')!.textContent, at).toBe('');
      }
      reload.mockClear(); document.body.innerHTML = page;
      mountExistingSession({ ...signedIn(), signOut: vi.fn().mockRejectedValue(new Error('network')) }, config);
      document.querySelector<HTMLAnchorElement>('.switch')!.click();
      await vi.waitFor(() => expect(document.querySelector('[role="alert"]')!.textContent).toBe('Could not switch accounts. Try again.'));
      expect(reload).not.toHaveBeenCalled();
    } finally { reload.mockRestore(); location.hash = ''; }
  });

  it("ends at the page's home with nothing to resume, and at the authorization a link carries otherwise", async () => {
    const web = { ...config, home: 'https://app.yoke.is/' };
    const clerk = signedIn();
    mountExistingSession(clerk, web);
    submit(); await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledWith('https://app.yoke.is/'));

    const authorize = `https://clerk.example.test/oauth/authorize?client_id=desktop&response_type=code&redirect_uri=${encodeURIComponent('https://app.yoke.is/oauth/callback')}`;
    history.replaceState(null, '', '/sign-in?resume=' + encodeURIComponent(authorize));
    try {
      const resumed = signedIn();
      document.body.innerHTML = page;
      mountExistingSession(resumed, web);
      submit(); await vi.waitFor(() => expect(resumed.redirectWithAuth).toHaveBeenCalledWith(authorize));
    } finally { history.replaceState(null, '', '/'); }
  });
});

describe("signing the Mac in with its own client, which has no consent screen to pick a team on", () => {
  const config = { issuer: 'https://clerk.example.test', client: 'desktop', mac: 'mac', home: 'https://yoke.is/' };
  const page = '<h1></h1><p role="alert"></p><form><input type="email" name="email" required value="new@example.test"><button type="submit">Sign up</button></form><a class="switch" href="#">or log in</a>';
  const authorize = (client: string) => `https://clerk.example.test/oauth/authorize?client_id=${client}&response_type=code&redirect_uri=${encodeURIComponent('http://127.0.0.1:50999/callback')}`;
  const two = [{ organization: { id: 'org_a', name: 'Acme' } }, { organization: { id: 'org_b', name: '<b>Globex</b>' } }];
  const signedIn = (orgs: unknown[] = two, active: string | null = null) => {
    const clerk: any = {
      session: { id: 'sess_1' },
      user: { firstName: 'Sam', fullName: null, primaryEmailAddress: null, getOrganizationMemberships: vi.fn().mockResolvedValue({ data: orgs }) },
      organization: active ? { id: active } : null,
      setActive: vi.fn(async ({ organization }: { organization?: string }) => { if (organization) clerk.organization = { id: organization }; }),
      createOrganization: vi.fn(),
      redirectWithAuth: vi.fn(),
    };
    return clerk;
  };
  const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  const settleQuick = () => new Promise((r) => setTimeout(r, 20));
  const choices = () => [...document.querySelectorAll<HTMLInputElement>('input[name="team"]')];
  const resume = (client: string) => history.replaceState(null, '', '/sign-in?resume=' + encodeURIComponent(authorize(client)));
  beforeEach(() => { sessionStorage.clear(); document.body.innerHTML = page; resume('mac'); });
  afterEach(() => history.replaceState(null, '', '/'));

  it('asks a person in several teams which one, names each as text, and signs into the one picked', async () => {
    const clerk = signedIn();
    mountExistingSession(clerk, config);
    submit();
    await vi.waitFor(() => expect(choices()).toHaveLength(2));
    expect(document.querySelector('h1')!.textContent).toBe('Which team should Yoke use?');
    expect(document.querySelectorAll('label')[1].textContent).toBe('<b>Globex</b>');
    expect(document.querySelector('b')).toBeNull();
    expect(clerk.redirectWithAuth).not.toHaveBeenCalled();
    choices()[1].checked = true;
    submit();
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledWith(authorize('mac')));
    expect(clerk.setActive).toHaveBeenLastCalledWith({ organization: 'org_b' });
  });

  it('starts on the team already active, and asks the same way right after an email code', async () => {
    const clerk = signedIn(two, 'org_b');
    mountExistingSession(clerk, config);
    submit();
    await vi.waitFor(() => expect(choices()).toHaveLength(2));
    expect(choices().map((c) => c.checked)).toEqual([false, true]);

    document.body.innerHTML = page;
    const fresh = signedIn();
    fresh.client = { signIn: { create: vi.fn().mockResolvedValue({ supportedFirstFactors: [{ strategy: 'email_code', emailAddressId: 'e' }], prepareFirstFactor: vi.fn(), attemptFirstFactor: vi.fn().mockResolvedValue({ status: 'complete', createdSessionId: 'sess_1' }) }) } };
    mountEmailPage(fresh, config);
    submit(); await vi.waitFor(() => expect(document.querySelector('input[name="code"]')).not.toBeNull());
    (document.querySelector('input[name="code"]') as HTMLInputElement).value = '424242';
    submit(); await vi.waitFor(() => expect(choices()).toHaveLength(2));
    expect(choices().map((c) => c.checked)).toEqual([true, false]);
    expect(fresh.redirectWithAuth).not.toHaveBeenCalled();
    submit(); await vi.waitFor(() => expect(fresh.redirectWithAuth).toHaveBeenCalledTimes(1));
    expect(fresh.setActive).toHaveBeenLastCalledWith({ organization: 'org_a' });

    // Clerk's bounce straight back after the pick goes on without asking again.
    document.body.innerHTML = page;
    mountExistingSession(fresh, config);
    await vi.waitFor(() => expect(fresh.redirectWithAuth).toHaveBeenCalledTimes(2));
    expect(choices()).toHaveLength(0);
  });

  it("asks the same way for the web app's own client, whose consent screen is off too", async () => {
    history.replaceState(null, '', '/sign-in?resume=' + encodeURIComponent(`https://clerk.example.test/oauth/authorize?client_id=web&response_type=code&redirect_uri=${encodeURIComponent('https://app.yoke.is/oauth/callback')}`));
    const clerk = signedIn();
    mountExistingSession(clerk, { ...config, web: 'web' });
    submit();
    await vi.waitFor(() => expect(choices()).toHaveLength(2));
    expect(clerk.redirectWithAuth).not.toHaveBeenCalled();
  });

  it("asks after another client's sign-in in this tab, and goes on without asking only for the client just picked for", async () => {
    // The shared client's sign-in goes on with no question and leaves its continue behind.
    resume('desktop');
    const clerk = signedIn();
    mountExistingSession(clerk, config);
    submit(); await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
    // The Mac's own client, a moment later in the same tab: shown, not continued, and its press asks.
    resume('mac'); document.body.innerHTML = page;
    mountExistingSession(clerk, config);
    await settleQuick();
    expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1);
    submit(); await vi.waitFor(() => expect(choices()).toHaveLength(2));
    submit(); await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(2));
    // Clerk's bounce back for that same client goes on without asking again.
    history.replaceState(null, '', '/sign-in?redirect_url=' + encodeURIComponent(authorize('mac').replace('/oauth/authorize?', '/oauth/authorize/continue?')));
    document.body.innerHTML = page;
    mountExistingSession(clerk, config);
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(3));
    expect(choices()).toHaveLength(0);
  });

  it("carries a Continue on yoke.is into the web app's sign-in, and a Continue into no other flow's", async () => {
    const webAuthorize = `https://clerk.example.test/oauth/authorize?client_id=web&response_type=code&redirect_uri=${encodeURIComponent('https://app.yoke.is/oauth/callback')}`;
    // yoke.is/sign-in, whose home is the web app; a Permissioned-preview login and a shared item's,
    // served bare on the same origin with their own homes.
    const yoke = { ...config, web: 'web', home: 'https://app.yoke.is/', homeClient: 'desktop' };
    const preview = { ...config, web: 'web', home: 'https://yoke.is/preview-open/ydp-1' };
    const shared = { ...config, web: 'web', home: 'https://yoke.is/s/auth/ch-1/token' };
    const open = (url: string | null) => {
      history.replaceState(null, '', url ? '/sign-in?resume=' + encodeURIComponent(url) : '/sign-in');
      document.body.innerHTML = page;
    };
    // Pressed Continue on `from`, then a moment later the same tab shows `to`: goes on, or asks.
    const carries = async (from: [string | null, typeof config], to: [string | null, typeof config]) => {
      sessionStorage.clear();
      const clerk = signedIn([two[0]]);
      open(from[0]); mountExistingSession(clerk, from[1]);
      submit(); await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
      open(to[0]); mountExistingSession(clerk, to[1]);
      await settleQuick();
      return clerk.redirectWithAuth.mock.calls.length > 1;
    };
    const bareYoke: [null, typeof config] = [null, yoke];
    // The web app signs in with the relay's own client: a Continue on yoke.is goes straight on.
    expect(await carries(bareYoke, [authorize('desktop'), yoke])).toBe(true);
    // Never into the Mac's client or the web app's own, which ask for a team.
    expect(await carries(bareYoke, [authorize('mac'), yoke])).toBe(false);
    expect(await carries(bareYoke, [webAuthorize, yoke])).toBe(false);
    // Nor across to another flow's bare page, either way, nor from one of those into a client.
    for (const other of [preview, shared]) {
      expect(await carries(bareYoke, [null, other])).toBe(false);
      expect(await carries([authorize('desktop'), yoke], [null, other])).toBe(false);
      expect(await carries([null, other], [authorize('desktop'), yoke])).toBe(false);
      expect(await carries([null, other], [null, yoke])).toBe(false);
    }
    expect(await carries([null, preview], [null, shared])).toBe(false);
    // A bare page's own bounce back still goes on.
    expect(await carries([null, preview], [null, preview])).toBe(true);
    // A Continue made for the Mac's client carries into no other.
    for (const to of [[authorize('desktop'), yoke], [webAuthorize, yoke], bareYoke, [null, preview]] as [string | null, typeof config][])
      expect(await carries([authorize('mac'), yoke], to)).toBe(false);
    // One saved with no client, as before this page named them, matches nothing.
    for (const [url, cfg] of [[authorize('desktop'), yoke], [authorize('mac'), yoke], [null, yoke], [null, preview]] as [string | null, typeof config][]) {
      sessionStorage.setItem('yoke-sign-in-continue', JSON.stringify({ session: 'sess_1', at: Date.now() }));
      const old = signedIn();
      open(url); mountExistingSession(old, cfg);
      await settleQuick();
      expect(old.redirectWithAuth).not.toHaveBeenCalled();
    }
  });

  it('does not ask with one team, nor for the shared client, whose consent screen asks', async () => {
    const one = signedIn([two[0]]);
    mountExistingSession(one, config);
    submit(); await vi.waitFor(() => expect(one.redirectWithAuth).toHaveBeenCalledTimes(1));
    expect(choices()).toHaveLength(0);

    resume('desktop'); document.body.innerHTML = page;
    const shared = signedIn();
    mountExistingSession(shared, config);
    submit(); await vi.waitFor(() => expect(shared.redirectWithAuth).toHaveBeenCalledWith(authorize('desktop')));
    expect(choices()).toHaveLength(0);
    expect(shared.setActive).not.toHaveBeenCalled();
  });

  it('says so and stays put when the teams cannot be read or the pick cannot be saved', async () => {
    const unread = signedIn();
    unread.user.getOrganizationMemberships = vi.fn().mockResolvedValueOnce({ data: two }).mockRejectedValue(new Error('network'));
    mountExistingSession(unread, config);
    submit();
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/Could not prepare project access/));
    expect(unread.redirectWithAuth).not.toHaveBeenCalled();

    document.body.innerHTML = page;
    const unsaved = signedIn();
    unsaved.setActive = vi.fn().mockRejectedValue(new Error('network'));
    mountExistingSession(unsaved, config);
    submit(); await vi.waitFor(() => expect(choices()).toHaveLength(2));
    submit();
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/Could not continue with that team/));
    expect(unsaved.redirectWithAuth).not.toHaveBeenCalled();
    expect(choices()).toHaveLength(2);

    // A pick that saved but couldn't go on is tried again from the same list.
    document.body.innerHTML = page;
    const stalled = signedIn();
    stalled.redirectWithAuth = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue(undefined);
    mountExistingSession(stalled, config);
    submit(); await vi.waitFor(() => expect(choices()).toHaveLength(2));
    expect(document.querySelector('.switch')!.textContent).toBe('Use a different account');
    submit();
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/Could not continue with that team/));
    submit();
    await vi.waitFor(() => expect(stalled.redirectWithAuth).toHaveBeenCalledTimes(2));
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('');
  });
});


describe('asking someone with no name for one', () => {
  const config = { issuer: 'https://clerk.example.test', client: 'desktop', mac: 'mac', home: 'https://yoke.is/' };
  const page = '<h1></h1><p role="alert"></p><form><input type="email" name="email" required value="new@example.test"><button type="submit">Sign up</button></form><a class="switch" href="#">or log in</a>';
  const signedIn = (user: object = {}, orgs: unknown[] = [{ organization: { id: 'org_a', name: 'Acme' } }]) => {
    const clerk: any = {
      session: { id: 'sess_1' },
      user: { firstName: null, lastName: null, username: null, primaryEmailAddress: { emailAddress: 'new@example.test' }, update: vi.fn().mockResolvedValue({}), getOrganizationMemberships: vi.fn().mockResolvedValue({ data: orgs }), ...user },
      organization: null, setActive: vi.fn(), createOrganization: vi.fn(), redirectWithAuth: vi.fn(),
    };
    return clerk;
  };
  const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  const input = () => document.querySelector<HTMLInputElement>('input[name="name"]');
  const alert = () => document.querySelector('[role="alert"]')!.textContent;
  const open = async (clerk: unknown) => { document.body.innerHTML = page; mountExistingSession(clerk, config); submit(); };
  beforeEach(() => { sessionStorage.clear(); document.body.innerHTML = page; });
  afterEach(() => { vi.restoreAllMocks(); history.replaceState(null, '', '/'); });

  it('asks once they press Continue, saves it as first and last name, then goes on', async () => {
    const clerk = signedIn();
    await open(clerk);
    await vi.waitFor(() => expect(input()).not.toBeNull());
    expect(document.querySelector('h1')!.textContent).toBe('What should we call you?');
    expect(clerk.redirectWithAuth).not.toHaveBeenCalled();
    input()!.value = '  Ludwig  van Beethoven ';
    submit();
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
    expect(clerk.user.update).toHaveBeenCalledWith({ firstName: 'Ludwig', lastName: 'van Beethoven' });
  });

  it('keeps saying which invite it is for while it asks, until they go on', async () => {
    history.replaceState(null, '', '/sign-in#invited=Garden');
    const clerk = signedIn();
    document.body.innerHTML = page.replace('<p role', '<p class="invited" hidden></p><p role');
    mountExistingSession(clerk, config);
    submit();
    await vi.waitFor(() => expect(input()).not.toBeNull());
    const line = document.querySelector<HTMLElement>('.invited')!;
    expect([line.hidden, line.textContent]).toEqual([false, "You're invited to Garden. Continue to join it with this account."]);
    input()!.value = 'Ada';
    submit();
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
  });

  it('asks right after an email code too, and then which team', async () => {
    const mac = `https://clerk.example.test/oauth/authorize?client_id=mac&response_type=code&redirect_uri=${encodeURIComponent('http://127.0.0.1:50999/callback')}`;
    history.replaceState(null, '', '/sign-in?resume=' + encodeURIComponent(mac));
    const clerk = signedIn({}, ['org_a', 'org_b'].map((id) => ({ organization: { id, name: id } })));
    clerk.organization = { id: 'org_a' };
    clerk.client = { signIn: { create: vi.fn().mockResolvedValue({ supportedFirstFactors: [{ strategy: 'email_code', emailAddressId: 'e' }], prepareFirstFactor: vi.fn(), attemptFirstFactor: vi.fn().mockResolvedValue({ status: 'complete', createdSessionId: 'sess_1' }) }) } };
    mountEmailPage(clerk, config);
    submit(); await vi.waitFor(() => expect(document.querySelector('input[name="code"]')).not.toBeNull());
    document.querySelector<HTMLInputElement>('input[name="code"]')!.value = '424242';
    submit(); await vi.waitFor(() => expect(input()).not.toBeNull());
    input()!.value = '李小龍';
    submit(); await vi.waitFor(() => expect(document.querySelectorAll('input[name="team"]')).toHaveLength(2));
    expect(clerk.user.update).toHaveBeenCalledWith({ firstName: '李小龍', lastName: '' });
    submit(); await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledWith(mac));
  });

  it.each([['a first name', { firstName: 'Sam' }], ['a username when the name holds an address', { firstName: 'sam@example.com', username: 'sam' }], ['a last name alone', { lastName: 'Sato' }], ['a username', { username: 'sam' }]])('never asks someone with %s', async (_, user) => {
    const clerk = signedIn(user);
    await open(clerk);
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
    expect(input()).toBeNull();
  });

  it('asks when an email address in either name field hides the whole name', async () => {
    const clerk = signedIn({ firstName: 'ada@example.com', lastName: 'Smith' });
    await open(clerk);
    await vi.waitFor(() => expect(input()).not.toBeNull());
    expect(personName('ada@example.com Smith')).toBe('');
  });

  it('takes a second press while the first is being saved as one', async () => {
    let saved = () => {};
    const clerk = signedIn({ update: vi.fn(() => new Promise<void>((done) => { saved = done; })) });
    await open(clerk); await vi.waitFor(() => expect(input()).not.toBeNull());
    input()!.value = 'Ada'; submit(); submit(); saved();
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
    expect(clerk.user.update).toHaveBeenCalledTimes(1);
  });

  it('never stops an automatic continue to ask', async () => {
    const clerk = signedIn();
    sessionStorage.setItem('yoke-sign-in-continue', JSON.stringify({ session: 'sess_1', client: 'home:https://yoke.is/', at: Date.now() }));
    mountExistingSession(clerk, config);
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
    expect(input()).toBeNull();
  });

  it.each([['mac', 'http://127.0.0.1:50999/callback'], ['web', 'https://app.yoke.is/oauth/callback']])('asks before going on to the %s client, and not again when Clerk sends them straight back', async (client, callback) => {
    const at = (path: string) => `https://clerk.example.test${path}?client_id=${client}&response_type=code&redirect_uri=${encodeURIComponent(callback)}`;
    const visit = (url: string, clerk: unknown) => {
      history.replaceState(null, '', '/sign-in?redirect_url=' + encodeURIComponent(url));
      document.body.innerHTML = page; mountExistingSession(clerk, { ...config, web: 'web' });
    };
    // The name can't be saved, so the account still has none when Clerk sends them back.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clerk = signedIn({ update: vi.fn().mockRejectedValue(new Error('network')) });
    visit(at('/oauth/authorize'), clerk);
    submit(); await vi.waitFor(() => expect(input()).not.toBeNull());
    expect(sessionStorage.getItem('yoke-sign-in-continue')).toBeNull();
    expect(clerk.redirectWithAuth).not.toHaveBeenCalled();
    input()!.value = 'Ada'; submit();
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));

    const back = at('/oauth/authorize/continue');
    visit(back, clerk);
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenLastCalledWith(back));
    expect(input()).toBeNull();
    // A later visit is a new sign-in, so it asks again.
    visit(at('/oauth/authorize'), clerk);
    submit(); await vi.waitFor(() => expect(input()).not.toBeNull());
    expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(2);
  });

  it('stays to say so for a name others could not see', async () => {
    const clerk = signedIn();
    await open(clerk); await vi.waitFor(() => expect(input()).not.toBeNull());
    for (const [name, says] of [['ada@example.com', /email address/], ['\u3164', /Type a name/], ['x'.repeat(41), /40 characters/]] as const) {
      input()!.value = name; submit();
      await vi.waitFor(() => expect(alert()).toMatch(says));
    }
    expect(clerk.user.update).not.toHaveBeenCalled();
    expect(clerk.redirectWithAuth).not.toHaveBeenCalled();
  });

  it('still signs them in when the name cannot be saved, and logs only a code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clerk = signedIn({ update: vi.fn().mockRejectedValue({ errors: [{ code: 'form_param_unknown', message: 'Ada' }] }) });
    await open(clerk); await vi.waitFor(() => expect(input()).not.toBeNull());
    input()!.value = 'Ada'; submit();
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(1));
    expect(warn.mock.calls).toEqual([['Yoke sign-in:', 'form_param_unknown']]);
  });

  it('can be sent again when going on fails', async () => {
    const clerk = signedIn();
    clerk.redirectWithAuth = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue(undefined);
    await open(clerk); await vi.waitFor(() => expect(input()).not.toBeNull());
    input()!.value = 'Ada'; submit();
    await vi.waitFor(() => expect(alert()).toBe('Could not continue. Try again.'));
    submit();
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledTimes(2));
  });

  it('counts as a name what the server does', () => {
    for (const name of ['Ada', 'X', '李', "O'Brien-Smith", 'می\u200cنا', '👩\u200d🚀', '', '  \u00a0\u3000', '\u200b', '\u202e\u2066', '\u3164\u115f\uffa0', '\u2800', '\u00ad', 'ada@example.com', 'Ada ada@example.com', 'a @ b'])
      expect(usableName(name), JSON.stringify(name)).toBe(personName(name) !== '');
  });
});

describe('why the page asks someone signing in on the iPhone', () => {
  const page = '<h1>Sign up or log in</h1><p role="alert"></p><form><input type="email" name="email" required><button type="submit">Sign up</button></form><a class="switch" href="#">or log in</a>';
  const config = { issuer: 'https://clerk.example.test', client: 'desktop', mac: 'mac', web: 'web', home: 'https://yoke.is/' };
  const resume = (client: string, back: string) =>
    history.replaceState(null, '', `/sign-in?resume=${encodeURIComponent(`https://clerk.example.test/oauth/authorize?client_id=${client}&response_type=code&redirect_uri=${encodeURIComponent(back)}`)}`);
  const why = () => [...document.querySelectorAll('.why')].map((p) => p.textContent);
  const SENTENCE = 'To connect your iPhone to your Mac, use the same Yoke account here as on the Mac.';
  const session = { user: { firstName: 'Sam' }, session: { id: 's' } } as any;
  beforeEach(() => { sessionStorage.clear(); document.body.innerHTML = page; });
  afterEach(() => { history.replaceState(null, '', '/'); });

  it.each(['is.yoke.ios://oauth/callback', 'https://yoke.is/signed-in/iphone'])('says so under the heading, for %s', (back) => {
    resume('desktop', back);
    mountEmailPage({ client: {} } as any, config);
    expect(why()).toEqual([SENTENCE]);
    expect(document.querySelector('h1')!.nextElementSibling!.className).toBe('why');
    // Someone already signed in here sees it too: they may be about to continue as the wrong account.
    document.body.innerHTML = page;
    mountExistingSession(session, config);
    expect([document.querySelector('h1')!.textContent, why()]).toEqual(['Continue as Sam', [SENTENCE]]);
  });
  it('says it once when the email page turns into the signed-in one', () => {
    resume('desktop', 'is.yoke.ios://oauth/callback');
    mountEmailPage({ client: {} } as any, config);
    mountExistingSession(session, config);
    expect(why()).toEqual([SENTENCE]);
  });
  it.each([['mac', 'http://127.0.0.1:50999/callback'], ['desktop', 'http://127.0.0.1:50999/callback'], ['web', 'https://app.yoke.is/oauth/callback']])('says nothing of an iPhone to %s at %s', (client, back) => {
    resume(client, back);
    mountEmailPage({ client: {} } as any, config);
    mountExistingSession(session, config);
    expect(why()).toEqual([]);
  });
  it('says nothing of an iPhone with nothing to resume', () => {
    mountEmailPage({ client: {} } as any, config);
    expect(why()).toEqual([]);
  });
});
