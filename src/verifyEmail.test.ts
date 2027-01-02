// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import { accountParam, mountVerifyEmail } from '../relay/src/sign-in-client.js';

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const heading = () => document.querySelector('h1')!.textContent;
const says = () => document.querySelector('[role="alert"]')!.textContent;
const link = () => document.querySelector<HTMLAnchorElement>('.switch')!;
const submit = async (typed?: string) => {
  if (typed !== undefined) document.querySelector('input')!.value = typed;
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
};
const address = (emailAddress: string, status = 'unverified') => ({
  id: `idn_${emailAddress}`, emailAddress, verification: { status },
  prepareVerification: vi.fn(async () => {}),
  attemptVerification: vi.fn(async ({ code }: { code: string }) => {
    if (code !== '123456') throw { errors: [{ code: 'form_code_incorrect', message: 'private detail' }] };
    return { verification: { status: 'verified' } };
  }),
});
const signedIn = (id: string, ...emailAddresses: ReturnType<typeof address>[]) => ({
  user: { id, emailAddresses, primaryEmailAddressId: emailAddresses.at(-1)?.id, primaryEmailAddress: emailAddresses.at(-1) } as object | null,
  signOut: vi.fn(async function (this: { user: unknown }) { this.user = null; }),
  setActive: vi.fn(async () => {}),
  client: { signIn: { create: vi.fn() }, signUp: { create: vi.fn() } },
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  document.body.innerHTML = '<h1></h1><p role="alert"></p><form></form><div id="clerk-protect-check"></div><a class="switch" href="#"></a>';
});

it('sends a code to the primary address only when asked, and says when Clerk has verified it', async () => {
  const other = address('old@example.test'), mine = address('ada@example.test');
  mountVerifyEmail(signedIn('user_1', other, mine), 'user_1');
  expect(says()).toBe('We\u2019ll send a code to ada@example.test.');
  expect(mine.prepareVerification).not.toHaveBeenCalled();
  await submit();
  expect(mine.prepareVerification).toHaveBeenCalledWith({ strategy: 'email_code' });
  expect(other.prepareVerification).not.toHaveBeenCalled();
  expect(heading()).toBe('Check your email');
  await submit('000000');
  expect(heading()).toBe('Check your email');
  expect(says()).toBe('Could not verify your email. Check the code and try again.');
  await submit('123456');
  expect(heading()).toBe('Your email is verified');
  expect(says()).toContain('ada@example.test is verified.');
  expect(document.querySelector('button')).toBeNull();
});

it("doesn't call an address verified until Clerk does", async () => {
  const mine = address('ada@example.test');
  mine.attemptVerification.mockResolvedValue({ verification: { status: 'unverified' } });
  mountVerifyEmail(signedIn('user_1', mine), 'user_1');
  await submit();
  await submit('123456');
  expect(heading()).toBe('Check your email');
});

it('sends a new code from the code step', async () => {
  const mine = address('ada@example.test');
  mountVerifyEmail(signedIn('user_1', mine), 'user_1');
  await submit();
  link().click(); await flush();
  expect(mine.prepareVerification).toHaveBeenCalledTimes(2);
  expect(heading()).toBe('Check your email');
});

it('sends nothing for an account other than the one the app is signed in to', async () => {
  const theirs = address('bo@example.test');
  const clerk = signedIn('user_2', theirs);
  mountVerifyEmail(clerk, 'user_1');
  expect(says()).toContain('This browser is logged in as bo@example.test');
  await submit();
  expect(clerk.signOut).toHaveBeenCalled();
  expect(theirs.prepareVerification).not.toHaveBeenCalled();
  expect(heading()).toBe('Log in to verify your email');
});

it('says so when an address is verified already, or the account has none', () => {
  mountVerifyEmail(signedIn('user_1', address('ada@example.test', 'verified'), address('new@example.test')), 'user_1');
  expect(heading()).toBe('Your email is verified');
  expect(says()).toContain('ada@example.test');
  mountVerifyEmail(signedIn('user_1'), 'user_1');
  expect(says()).toBe('Your Yoke account has no email address. Ask for help at yoke.is/support.');
});

it('logs in someone signed out, and never starts an account for them', async () => {
  const clerk = signedIn('user_1');
  clerk.user = null;
  mountVerifyEmail(clerk, 'user_1');
  clerk.client.signIn.create.mockRejectedValueOnce({ errors: [{ code: 'form_identifier_not_found' }] });
  await submit('nobody@example.test');
  expect(clerk.client.signUp.create).not.toHaveBeenCalled();
  expect(says()).toBe('No Yoke account logs in with that address. Ask for help at yoke.is/support.');
  clerk.client.signIn.create.mockResolvedValue({
    supportedFirstFactors: [{ strategy: 'email_code', emailAddressId: 'e1' }], prepareFirstFactor: vi.fn(),
    attemptFirstFactor: vi.fn(async () => ({ status: 'complete', createdSessionId: 'sess_1' })),
  });
  await submit('ada@example.test');
  clerk.setActive.mockImplementation(async () => { clerk.user = signedIn('user_1', address('ada@example.test')).user; });
  await submit('123456');
  expect(clerk.setActive).toHaveBeenCalledWith({ session: 'sess_1' });
  expect(heading()).toBe('Verify your email address');
});

it('reads only a user id from the address', () => {
  expect(accountParam('#user_2abC')).toBe('user_2abC');
  for (const bad of ['', '#', '#org_1', '#user_', '#user_1&x=<b>']) expect(accountParam(bad)).toBeNull();
});
