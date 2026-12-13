import { describe, expect, it, vi } from 'vitest';
import { beginEmail, resumeUrl, verifyEmail } from '../relay/src/sign-in-client.js';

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
  it('resumes only the pinned native client on the configured Clerk issuer', () => {
    const good = 'https://clerk.example.test/oauth/authorize?client_id=desktop&response_type=code';
    expect(resumeUrl(good, 'https://clerk.example.test', 'desktop')).toBe(good);
    expect(resumeUrl(null, 'https://clerk.example.test', 'desktop')).toBeNull();
    for (const url of [good.replace('clerk.example.test', 'evil.test'), good.replace('desktop', 'other'), good.replace('/oauth/authorize', '/other'), good.replace('response_type=code', 'response_type=token')])
      expect(() => resumeUrl(url, 'https://clerk.example.test', 'desktop')).toThrow('invalid_resume');
  });
});
