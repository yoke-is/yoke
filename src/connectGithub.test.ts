// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backFromGithub, mountConnectGithub, mountEmailPage } from '../relay/src/sign-in-client.js';

const PAGE = '<h1></h1><p role="alert"></p><form><input type="email" name="email" required><button type="submit">Sign up</button></form><div id="clerk-protect-check"></div><a class="switch" href="#">or log in</a>';
const GITHUB_URL = 'https://github.com/login/oauth/authorize?state=s';
const on = { userSettings: { social: { oauth_github: { enabled: true } } } };
const config = { issuer: 'https://clerk.example.test', client: 'desktop', home: 'https://app.yoke.is/' };
const refuse = (code: string) => Promise.reject({ errors: [{ code }] });
const text = (selector: string) => document.querySelector(selector)!.textContent;
const press = (selector: string) => document.querySelector<HTMLElement>(selector)!.click();
const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
let assign: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  document.body.innerHTML = PAGE;
  sessionStorage.clear();
  assign = vi.spyOn(location, 'assign').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('Continue with GitHub', () => {
  const user = { firstName: 'Ada', getOrganizationMemberships: async () => ({ data: [{ organization: { id: 'org_a' } }] }) };
  const clerkWith = (over: Record<string, unknown> = {}) => ({
    __internal_environment: on, buildUrlWithAuth: (u: string) => u, setActive: vi.fn(), redirectWithAuth: vi.fn(),
    client: { signIn: { create: vi.fn().mockResolvedValue({ firstFactorVerification: { externalVerificationRedirectURL: new URL(GITHUB_URL) } }) }, signUp: { create: vi.fn() } },
    ...over,
  }) as any;

  it('shows only when Clerk has GitHub on', () => {
    for (const env of [undefined, {}, { userSettings: { social: { oauth_github: { enabled: false } } } }]) {
      document.body.innerHTML = PAGE;
      mountEmailPage(clerkWith({ __internal_environment: env }), config);
      expect(document.querySelector('.github')).toBeNull();
    }
    mountEmailPage(clerkWith(), config);
    expect(text('.github')).toBe('Continue with GitHub');
  });

  it('goes to GitHub by the address Clerk gives, and comes back to this page', async () => {
    const clerk = clerkWith();
    mountEmailPage(clerk, config);
    press('.github');
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(GITHUB_URL));
    const here = location.origin + location.pathname + location.search;
    expect(clerk.client.signIn.create).toHaveBeenCalledWith({ strategy: 'oauth_github', redirectUrl: here, actionCompleteRedirectUrl: here });
    expect(backFromGithub()).toBe(true);
  });

  it('says so when GitHub cannot be opened, and leaves email usable', async () => {
    const clerk = clerkWith();
    clerk.client.signIn.create = () => refuse('action_blocked');
    mountEmailPage(clerk, config);
    press('.github');
    await vi.waitFor(() => expect(text('[role="alert"]')).toBe('Could not open GitHub. Try again, or use your email.'));
    expect(backFromGithub()).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('.github')!.disabled).toBe(false);
  });

  const comeBack = (over: Record<string, unknown>) => {
    sessionStorage.setItem('yoke-sign-in-github', String(Date.now()));
    const clerk = clerkWith(over);
    mountEmailPage(clerk, config);
    return clerk;
  };

  it('goes straight on when the session has begun, without another press', async () => {
    const clerk = comeBack({ user });
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledWith('https://app.yoke.is/'));
    expect(backFromGithub()).toBe(false);
  });

  it('still names the project an invite is for after the trip to GitHub, which is not told of it', async () => {
    const said = () => { const line = document.querySelector<HTMLElement>('.invited')!; return line.hidden ? null : line.textContent; };
    const open = () => { document.body.innerHTML = PAGE.replace('</h1>', '</h1><p class="invited" hidden></p>'); };
    const JOIN = "You're invited to Garden. Sign up or log in to join: use your email address or GitHub, whether or not you have an account.";
    const leave = async () => {
      open();
      const clerk = clerkWith();
      mountEmailPage(clerk, config);
      press('.github');
      await vi.waitFor(() => expect(assign).toHaveBeenCalled());
      expect(JSON.stringify(clerk.client.signIn.create.mock.calls)).not.toContain('Garden');
      history.replaceState(null, '', location.pathname);
      assign.mockClear();
      open();
    };
    try {
      history.replaceState(null, '', '#invited=Garden');
      await leave();
      mountEmailPage(clerkWith({ client: { signIn: { firstFactorVerification: { error: { code: 'oauth_access_denied' } } } } }), config);
      await vi.waitFor(() => expect(said()).toBe(JOIN));

      // The address names it again, so a second try does too.
      await leave();
      const signUp = { status: 'missing_requirements', missingFields: ['email_address'] };
      mountEmailPage(clerkWith({ client: { signIn: { firstFactorVerification: { status: 'transferable' } }, signUp: { create: async () => signUp } } }), config);
      // Not while it is still finishing.
      expect(said()).toBeNull();
      await vi.waitFor(() => expect(said()).toBe("You're invited to Garden. Add your email address to join."));

      // A later trip with no invite names none, not even one left by a trip nobody came back from.
      sessionStorage.setItem('yoke-sign-in-invited', 'invited=Garden');
      history.replaceState(null, '', location.pathname);
      await leave();
      mountEmailPage(clerkWith({ client: { signIn: {} } }), config);
      await vi.waitFor(() => expect(text('[role="alert"]')).toBe('Could not sign in with GitHub. Try again, or use your email.'));
      expect(said()).toBeNull();

      // Nor does the page that connects GitHub, which joins nothing.
      open();
      sessionStorage.setItem('yoke-sign-in-github', String(Date.now()));
      sessionStorage.setItem('yoke-sign-in-invited', 'invited=Garden');
      mountEmailPage(clerkWith({ client: { signIn: {} } }), { ...config, back: null });
      await vi.waitFor(() => expect(text('[role="alert"]')).toBe('Could not sign in with GitHub. Try again, or use your email.'));
      expect(said()).toBeNull();
      // Its address has no name either, for the page that continues with the account to show.
      expect(location.hash).toBe('');
      expect(sessionStorage.getItem('yoke-sign-in-invited')).toBeNull();
    } finally { history.replaceState(null, '', location.pathname); }
  });

  it('makes an account for someone with none, then goes on', async () => {
    const create = vi.fn().mockResolvedValue({ status: 'complete', createdSessionId: 'sess_new' });
    const clerk = comeBack({ client: { signIn: { firstFactorVerification: { status: 'transferable' } }, signUp: { create } } });
    clerk.setActive.mockImplementation(async () => { clerk.user = user; });
    await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith({ transfer: true });
    expect(clerk.setActive).toHaveBeenCalledWith({ session: 'sess_new' });
  });

  describe('when Clerk takes no address from GitHub', () => {
    const type = (name: string, value: string) => { document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.value = value; submit(); };
    const newPerson = (over: Record<string, unknown> = {}) => {
      const done = { status: 'complete', createdSessionId: 'sess_new' };
      const signUp: any = { status: 'missing_requirements', missingFields: ['email_address'], prepareEmailAddressVerification: vi.fn(), attemptEmailAddressVerification: vi.fn().mockResolvedValue(done), ...over };
      signUp.update ??= vi.fn().mockResolvedValue(signUp);
      const signIn = { firstFactorVerification: { status: 'transferable' }, create: vi.fn() };
      const clerk = comeBack({ client: { signIn, signUp: { create: vi.fn().mockResolvedValue(signUp) } } });
      clerk.setActive.mockImplementation(async () => { clerk.user = user; });
      return { clerk, signUp, signIn };
    };
    const asked = () => vi.waitFor(() => expect(text('h1')).toBe('What\u2019s your email address?'));
    const coded = () => vi.waitFor(() => expect(text('h1')).toBe('Check your email'));

    it('asks for one and makes the account only once its emailed code is right', async () => {
      const { clerk, signUp } = newPerson();
      await asked();
      expect(text('[role="alert"]')).toBe('We\u2019ll send it a code. If it already has a Yoke account, you\u2019ll log in to that one, without GitHub.');
      expect(document.querySelector('.github')).toBeNull();
      type('email', ' ada@example.test ');
      await coded();
      expect(signUp.update).toHaveBeenCalledWith({ emailAddress: 'ada@example.test' });
      expect(signUp.prepareEmailAddressVerification).toHaveBeenCalledWith({ strategy: 'email_code' });
      signUp.attemptEmailAddressVerification.mockRejectedValueOnce({ errors: [{ code: 'form_code_incorrect' }] });
      type('code', '111111');
      await vi.waitFor(() => expect(text('[role="alert"]')).toBe('Could not complete sign-in. Check the code and try again.'));
      expect(clerk.setActive).not.toHaveBeenCalled();
      type('code', '424242');
      await vi.waitFor(() => expect(clerk.redirectWithAuth).toHaveBeenCalledWith('https://app.yoke.is/'));
      expect(signUp.attemptEmailAddressVerification).toHaveBeenLastCalledWith({ code: '424242' });
      expect(clerk.setActive).toHaveBeenCalledWith({ session: 'sess_new' });
    });

    it('logs in to the account an address already has, by a code to it, and never by GitHub', async () => {
      const { clerk, signUp, signIn } = newPerson({ update: vi.fn(() => refuse('form_identifier_exists')) });
      const login = { supportedFirstFactors: [{ strategy: 'email_code', emailAddressId: 'idn_1' }], prepareFirstFactor: vi.fn(), attemptFirstFactor: vi.fn().mockResolvedValue({ status: 'complete', createdSessionId: 'sess_old' }) };
      signIn.create.mockResolvedValue(login);
      await asked();
      type('email', 'ada@example.test');
      await coded();
      expect(signIn.create).toHaveBeenCalledWith({ identifier: 'ada@example.test' });
      expect(login.prepareFirstFactor).toHaveBeenCalledWith({ strategy: 'email_code', emailAddressId: 'idn_1' });
      expect(clerk.setActive).not.toHaveBeenCalled();
      expect(signUp.attemptEmailAddressVerification).not.toHaveBeenCalled();
      type('code', '424242');
      await vi.waitFor(() => expect(clerk.setActive).toHaveBeenCalledWith({ session: 'sess_old' }));
    });

    it('goes back to the address from the code, keeping the GitHub sign-up', async () => {
      const { signUp } = newPerson();
      await asked();
      type('email', 'typo@example.test');
      await coded();
      press('.switch');
      await asked();
      type('email', 'ada@example.test');
      await coded();
      expect(signUp.update).toHaveBeenLastCalledWith({ emailAddress: 'ada@example.test' });
    });

    it('no longer goes back to the address once the code was right', async () => {
      const reload = vi.spyOn(location, 'reload').mockImplementation(() => {});
      const { clerk } = newPerson();
      clerk.setActive.mockImplementation(async () => { clerk.user = { ...user, firstName: '' }; });
      await asked();
      type('email', 'ada@example.test');
      await coded();
      type('code', '424242');
      await vi.waitFor(() => expect(document.querySelector('input[name="name"]')).not.toBeNull());
      const heading = text('h1');
      await vi.waitFor(() => { press('.switch'); expect(reload).toHaveBeenCalled(); });
      expect(text('h1')).toBe(heading);
    });

    it('lets them try again when the code could not be sent', async () => {
      const { signUp } = newPerson();
      await asked();
      signUp.update.mockImplementationOnce(() => refuse('too_many_requests'));
      type('email', 'ada@example.test');
      await vi.waitFor(() => expect(text('[role="alert"]')).toBe('Could not send a code. Check your email address and try again.'));
      type('email', 'ada@example.test');
      await coded();
    });

    it('stops at anything else missing', async () => {
      newPerson({ missingFields: ['email_address', 'phone_number'] });
      await vi.waitFor(() => expect(text('[role="alert"]')).toBe('Could not sign in with GitHub. Try again, or use your email.'));
    });
  });

  it('makes no account and goes nowhere when GitHub was refused', async () => {
    const create = vi.fn();
    const clerk = comeBack({ client: { signIn: { status: 'needs_identifier', firstFactorVerification: { status: 'unverified', error: { code: 'oauth_access_denied' } } }, signUp: { create } } });
    await vi.waitFor(() => expect(text('[role="alert"]')).toBe('Could not sign in with GitHub. Try again, or use your email.'));
    expect(create).not.toHaveBeenCalled(); expect(clerk.setActive).not.toHaveBeenCalled(); expect(clerk.redirectWithAuth).not.toHaveBeenCalled();
    expect(text('h1')).toBe('Sign up or log in');
  });

  it('ignores what an old attempt left when the person did not just come back', () => {
    sessionStorage.setItem('yoke-sign-in-github', String(Date.now() - 11 * 60_000));
    const create = vi.fn();
    mountEmailPage(clerkWith({ client: { signIn: { firstFactorVerification: { status: 'transferable' } }, signUp: { create } } }), config);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('Connect GitHub', () => {
  const page = { home: 'https://yoke.is/sign-in/connect-github', back: 'https://yoke.is/admin' };
  const clerkWith = (externalAccounts: unknown[] = []) => ({
    __internal_environment: on, buildUrlWithAuth: (u: string) => u,
    user: { primaryEmailAddress: { emailAddress: 'ada@example.test' }, externalAccounts, reload: vi.fn(), createExternalAccount: vi.fn().mockResolvedValue({ verification: { externalVerificationRedirectURL: new URL(GITHUB_URL) } }) },
    session: {
      startVerification: vi.fn().mockResolvedValue({ supportedFirstFactors: [{ strategy: 'email_code', emailAddressId: 'idn_1', safeIdentifier: 'a**@example.test' }] }),
      prepareFirstFactorVerification: vi.fn(), attemptFirstFactorVerification: vi.fn().mockResolvedValue({ status: 'complete' }),
    },
  }) as any;
  const linked = (status = 'verified') => ({ provider: 'github', username: 'ada', verification: { status }, destroy: vi.fn() });

  it('starts a link at GitHub for the account signed in here, and comes back to this page', async () => {
    const clerk = clerkWith();
    mountConnectGithub(clerk, page);
    expect(text('[role="alert"]')).toBe('Connect your GitHub account to ada@example.test.');
    submit();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(GITHUB_URL));
    expect(clerk.user.createExternalAccount).toHaveBeenCalledWith({ strategy: 'oauth_github', redirectUrl: page.home });
    expect(clerk.session.startVerification).not.toHaveBeenCalled();
  });

  it('asks for a code when Clerk wants to know it is still them, and links only once it is right', async () => {
    const clerk = clerkWith();
    clerk.user.createExternalAccount.mockImplementationOnce(() => refuse('session_reverification_required'));
    clerk.session.attemptFirstFactorVerification.mockResolvedValueOnce({ status: 'needs_first_factor' });
    mountConnectGithub(clerk, page);
    submit();
    await vi.waitFor(() => expect(text('h1')).toBe('Check your email'));
    expect(clerk.session.prepareFirstFactorVerification).toHaveBeenCalledWith({ strategy: 'email_code', emailAddressId: 'idn_1' });
    document.querySelector('input')!.value = '111111'; submit();
    await vi.waitFor(() => expect(text('[role="alert"]')).toBe('That didn\u2019t work. Check the code and try again.'));
    expect(clerk.user.createExternalAccount).toHaveBeenCalledTimes(1);
    document.querySelector('input')!.value = '424242'; submit();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(GITHUB_URL));
    expect(clerk.session.attemptFirstFactorVerification).toHaveBeenLastCalledWith({ strategy: 'email_code', code: '424242' });
  });

  it('keeps the action\u2019s own message when the code was right but the link then fails', async () => {
    const clerk = clerkWith();
    clerk.user.createExternalAccount.mockImplementationOnce(() => refuse('session_reverification_required')).mockImplementationOnce(() => refuse('internal_error'));
    mountConnectGithub(clerk, page);
    submit();
    await vi.waitFor(() => expect(text('h1')).toBe('Check your email'));
    document.querySelector('input')!.value = '424242'; submit();
    await vi.waitFor(() => expect(text('[role="alert"]')).toBe('Could not open GitHub. Try again.'));
    expect(text('form button')).toBe('Connect GitHub');
    submit();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(GITHUB_URL));
    expect(clerk.session.attemptFirstFactorVerification).toHaveBeenCalledTimes(1);
  });

  it('takes no second press while the link asked for with a right code is still being made', async () => {
    const clerk = clerkWith();
    let made!: (value: unknown) => void;
    clerk.user.createExternalAccount.mockImplementationOnce(() => refuse('session_reverification_required')).mockImplementationOnce(() => new Promise((resolve) => { made = resolve; }));
    mountConnectGithub(clerk, page);
    submit();
    await vi.waitFor(() => expect(text('h1')).toBe('Check your email'));
    document.querySelector('input')!.value = '424242'; submit();
    await vi.waitFor(() => expect(clerk.user.createExternalAccount).toHaveBeenCalledTimes(2));
    expect(document.querySelector<HTMLButtonElement>('form button')!.disabled).toBe(true);
    submit(); press('.switch');
    expect(text('h1')).toBe('Check your email');
    made({ verification: { externalVerificationRedirectURL: new URL(GITHUB_URL) } });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(GITHUB_URL));
    expect(clerk.user.createExternalAccount).toHaveBeenCalledTimes(2);
  });

  it('asks someone signed out to log in by email, never by the GitHub account they came to connect', () => {
    mountEmailPage({ __internal_environment: on, client: {} } as any, { ...config, ...page });
    expect(document.querySelector('.github')).toBeNull();
    expect([text('h1'), text('form button')]).toEqual(['Log in to connect GitHub', 'Log in']);
    expect(document.querySelector<HTMLElement>('.switch')!.hidden).toBe(true);
  });

  it('counts only a verified link as connected, and says why coming back without one failed', () => {
    mountConnectGithub(clerkWith([linked('unverified')]), page);
    expect(text('h1')).toBe('Connect GitHub');
    sessionStorage.setItem('yoke-connect-github', String(Date.now()));
    mountConnectGithub(clerkWith([linked('failed')]), page);
    expect(text('[role="alert"]')).toContain('GitHub wasn\u2019t connected.');
    mountConnectGithub(clerkWith([linked('failed')]), page);
    expect(text('[role="alert"]')).toBe('Connect your GitHub account to ada@example.test.');
  });

  it('names the connected account, offers the way back only when asked for it, and disconnects', async () => {
    const account = linked(), clerk = clerkWith([account]);
    mountConnectGithub(clerk, { ...page, back: null });
    expect(document.querySelector('form button')).toBeNull();
    mountConnectGithub(clerk, page);
    expect(text('[role="alert"]')).toBe('@ada is connected to ada@example.test.');
    submit();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('https://yoke.is/admin'));
    clerk.user.reload.mockImplementation(async () => { clerk.user.externalAccounts = []; });
    press('.switch');
    await vi.waitFor(() => expect(text('h1')).toBe('Connect GitHub'));
    expect(account.destroy).toHaveBeenCalledTimes(1);
  });
});
