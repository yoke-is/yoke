// The hosted email-code page uses Clerk's browser SDK; it never receives backend credentials.
export async function beginEmail(clerk, email) {
  try {
    const attempt = await clerk.client.signIn.create({ identifier: email });
    const factor = attempt.supportedFirstFactors?.find((f) => f.strategy === 'email_code');
    if (!factor) throw new Error('email_code_unavailable');
    await attempt.prepareFirstFactor({ strategy: 'email_code', emailAddressId: factor.emailAddressId });
    return { kind: 'sign_in', attempt };
  } catch (error) {
    if (!error?.errors?.some((e) => e.code === 'form_identifier_not_found')) throw error;
    const attempt = await clerk.client.signUp.create({ emailAddress: email });
    await attempt.prepareEmailAddressVerification({ strategy: 'email_code' });
    return { kind: 'sign_up', attempt };
  }
}

export async function verifyEmail(flow, code) {
  return flow.kind === 'sign_in'
    ? flow.attempt.attemptFirstFactor({ strategy: 'email_code', code })
    : flow.attempt.attemptEmailAddressVerification({ code });
}

/** A hosted login may resume only this desktop client's authorization on its configured issuer. */
export function resumeUrl(value, issuer, client) {
  if (!value) return null;
  const url = new URL(value);
  if (url.username || url.password || url.origin !== new URL(issuer).origin || url.pathname !== '/oauth/authorize' ||
      url.searchParams.get('client_id') !== client || url.searchParams.get('response_type') !== 'code')
    throw new Error('invalid_resume');
  return url.href;
}

export function mountEmailPage(clerk, config, root = document) {
  const form = root.querySelector('form'), heading = root.querySelector('h1');
  const toggle = root.querySelector('.switch'), error = root.querySelector('[role="alert"]');
  let flow = null, result = null, busy = false, signingUp = true, names = false;
  const next = resumeUrl(new URLSearchParams(location.search).get('redirect_url'), config.issuer, config.client);
  const button = () => form.querySelector('button[type="submit"]');
  const field = (text, name, attrs = {}) => {
    const label = root.createElement('label'); label.textContent = text;
    const input = root.createElement('input'); input.name = name; input.required = true;
    for (const [key, value] of Object.entries(attrs)) input.setAttribute(key, value);
    label.append(input); return label;
  };
  const submit = (label) => { const b = root.createElement('button'); b.type = 'submit'; b.textContent = label; return b; };
  const finish = async (value) => {
    result = value;
    if (value.status === 'complete' && value.createdSessionId) {
      await clerk.setActive({ session: value.createdSessionId });
      location.assign(next ?? config.home); return;
    }
    const missing = value.missingFields ?? [];
    if (flow.kind === 'sign_up' && missing.length && missing.every((f) => f === 'first_name' || f === 'last_name')) {
      heading.textContent = 'What should we call you?'; names = true;
      form.replaceChildren(...missing.map((f) => field(f === 'first_name' ? 'First name' : 'Last name', f, { autocomplete: f === 'first_name' ? 'given-name' : 'family-name' })), submit('Continue'));
      form.querySelector('input')?.focus(); return;
    }
    throw new Error('additional_verification_required');
  };
  toggle.addEventListener('click', (event) => {
    event.preventDefault(); if (busy) return;
    if (flow) { location.reload(); return; }
    signingUp = !signingUp; button().textContent = signingUp ? 'Sign up' : 'Log in';
    toggle.textContent = signingUp ? 'or log in' : 'or sign up'; form.querySelector('input')?.focus();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); if (busy || !form.reportValidity()) return;
    busy = true; error.textContent = ''; button().disabled = true;
    try {
      const data = new FormData(form);
      if (names) {
        await finish(await result.update({ firstName: data.get('first_name') || undefined, lastName: data.get('last_name') || undefined }));
      } else if (flow) {
        await finish(await verifyEmail(flow, String(data.get('code'))));
      } else {
        flow = await beginEmail(clerk, String(data.get('email')).trim());
        heading.textContent = 'Check your email';
        form.replaceChildren(field('Verification code', 'code', { inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxlength: '6' }), submit('Continue'));
        toggle.textContent = 'Use another email'; form.querySelector('input')?.focus();
      }
    } catch {
      // SDK response bodies can contain identifiers or challenge details; show no raw error.
      error.textContent = names ? 'Could not finish signing up. Try again.' : flow ? 'Could not complete sign-in. Check the code and try again.' : 'Could not send a code. Check your email address and try again.';
    } finally { busy = false; if (button()) button().disabled = false; }
  });
}
