/** The name the first organization gets; the relay's OWN_ORG_NAME is the same. */
const OWN_ORG_NAME = 'Yoke project';

/** The oldest first organization the person runs, ties broken by id: the one the relay picks too. */
function oldestOwn(memberships) {
  const time = (o) => new Date(o.createdAt ?? 0).getTime() || 0;
  return memberships
    .filter((m) => m.role === 'org:admin' && m.organization?.name === OWN_ORG_NAME)
    .map((m) => m.organization)
    .sort((a, b) => time(a) - time(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
}

/** Prepare the first project organization before OAuth fixes its organization grants. */
export async function ensureOrganization(clerk) {
  if (!clerk.user) throw new Error('not_signed_in');
  if (clerk.organization?.id) return clerk.organization.id;
  const { data } = await clerk.user.getOrganizationMemberships({ pageSize: 2 });
  // Several memberships are chosen on OAuth consent, never by API result ordering.
  if (data.length > 1) return undefined;
  let org = data[0]?.organization;
  if (!org) {
    const made = await clerk.createOrganization({ name: OWN_ORG_NAME });
    // Clerk can't make this atomic, so two tabs can each make one. As a best effort, each tab reads
    // the memberships again, settles on the oldest, and deletes its own if that isn't the oldest.
    // The new organization already exists, so a failed reread or delete never fails sign-in.
    const after = await clerk.user.getOrganizationMemberships({ pageSize: 100 }).then((r) => r.data, () => []);
    const first = oldestOwn(after);
    org = first && first.id !== made.id ? first : made;
    if (org !== made) await Promise.resolve().then(() => made.destroy()).catch(() => {});
  }
  await clerk.setActive({ organization: org.id });
  return org.id;
}

const TURNSTILE = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

/** Turnstile widgets render at Turnstile's flexible size (the card's width) unless the caller names a size. */
export function fitTurnstile(turnstile) {
  if (!turnstile || turnstile.yokeFitted) return turnstile;
  const render = turnstile.render.bind(turnstile);
  turnstile.render = (element, options = {}) => render(element, { size: 'flexible', ...options });
  turnstile.yokeFitted = true;
  return turnstile;
}

/** Load Turnstile, as Clerk's challenge script would, and fit it before that script renders its widget. */
async function loadProtect(url) {
  if (!globalThis.turnstile) await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TURNSTILE; script.async = true;
    script.onload = resolve; script.onerror = () => reject(new Error('turnstile_load_failed'));
    document.head.append(script);
  });
  fitTurnstile(globalThis.turnstile);
  return import(url);
}

/** Clerk's bot protection: run the challenge script Clerk names, then submit its proof.
 *  Clerk's own UI does this in a modal; this page loads only the headless SDK. */
export async function passProtectCheck(resource, container, load = loadProtect) {
  const check = resource?.protectCheck;
  if (!check) return resource;
  let url;
  try { url = new URL(check.sdkUrl); } catch { throw new Error('protect_check_invalid_sdk_url'); }
  // The page's CSP allows these scripts from port 443 only.
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !url.hostname.endsWith('.protect.clerk.com'))
    throw new Error('protect_check_invalid_sdk_url');
  if (!container) throw new Error('protect_check_no_container');
  // Like Clerk's own UI, keep the container laid out (a challenge widget may measure it): a visibility request only
  // spaces it from the form while it shows. Remove the widget once the script resolves, which it does only when its
  // proof is final.
  let proofToken;
  const setWidgetVisible = (visible) => { container.classList.toggle('showing', !!visible); };
  try {
    const run = (await load(url.href))?.default;
    if (typeof run !== 'function') throw new Error('protect_check_invalid_script');
    proofToken = await run(container, { token: check.token, uiHints: check.uiHints, setWidgetVisible });
  } finally { container.replaceChildren(); container.classList.remove('showing'); }
  return resource.submitProtectCheck({ proofToken });
}

// The hosted email-code page uses Clerk's browser SDK; it never receives backend credentials.
/** `existing`: only log in, never start an account for an address no account signs in with. */
export async function beginEmail(clerk, email, { container, load, existing = false } = {}) {
  let created;
  try { created = await clerk.client.signIn.create({ identifier: email }); }
  catch (error) {
    if (!error?.errors?.some((e) => e.code === 'form_identifier_not_found')) throw error;
    if (existing) throw new Error('no_account');
    const attempt = await passProtectCheck(await clerk.client.signUp.create({ emailAddress: email }), container, load);
    await attempt.prepareEmailAddressVerification({ strategy: 'email_code' });
    return { kind: 'sign_up', attempt };
  }
  const attempt = await passProtectCheck(created, container, load);
  const factor = attempt.supportedFirstFactors?.find((f) => f.strategy === 'email_code');
  if (!factor) throw new Error('email_code_unavailable');
  await attempt.prepareFirstFactor({ strategy: 'email_code', emailAddressId: factor.emailAddressId });
  return { kind: 'sign_in', attempt };
}

/** Email a code to the address typed for a sign-up that came from GitHub without one. An address that
 *  already has an account gets that account's own log-in code, so the page never says which it was. */
export async function addEmail(clerk, attempt, email, protect = {}) {
  try {
    const next = await passProtectCheck(await attempt.update({ emailAddress: email }), protect.container, protect.load);
    await next.prepareEmailAddressVerification({ strategy: 'email_code' });
    return { kind: 'sign_up', attempt: next };
  } catch (failure) {
    if (errorCode(failure) !== 'form_identifier_exists') throw failure;
    return beginEmail(clerk, email, protect);
  }
}

export async function verifyEmail(flow, code, { container, load } = {}) {
  const result = flow.kind === 'sign_in'
    ? await flow.attempt.attemptFirstFactor({ strategy: 'email_code', code })
    : await flow.attempt.attemptEmailAddressVerification({ code });
  return passProtectCheck(result, container, load);
}

/** The authorization to resume. Yoke sends it as `resume`: a development Clerk instance acts on
 *  a `redirect_url` naming its own authorize URL before this page renders. */
export function resumeParam(search) {
  const query = new URLSearchParams(search);
  return query.get('resume') ?? query.get('redirect_url');
}

/** What the address says after its #: `log-in`, `invited=NAME`, or both. */
const marksIn = (hash) => hash.slice(1).split('&').filter(Boolean);

/** The project an invite is for, as the web app's `#invited=` names it: "" when it has no name to
 *  show, null when nobody was invited. Only words for this page: they choose nothing here. */
export function invitedTo(hash) {
  const mark = 'invited=', said = marksIn(hash).find((part) => part.startsWith(mark));
  if (said === undefined) return null;
  let name = '';
  try { name = decodeURIComponent(said.slice(mark.length)).replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim(); } catch { /* unreadable: no name */ }
  const letters = [...name], seen = /[^\p{C}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u;
  if (!seen.test(letters.slice(0, 60).join(''))) return ''; // nothing in it to see
  return letters.length > 60 ? `${letters.slice(0, 60).join('')}…` : name;
}

/** Say above the form that the person was invited, and what to do about it. */
function sayInvited(root, words) {
  const name = invitedTo(location.hash), line = root.querySelector('.invited');
  if (name === null || !line) return;
  // The name is whatever the address says, so it stands apart from the page's own words.
  const shown = root.createElement(name ? 'b' : 'span');
  shown.textContent = name || 'a project';
  line.replaceChildren("You're invited to ", shown, `. ${words}`);
  line.hidden = false;
}

/** Clerk's account portal for an issuer: <app>.accounts.dev for a development instance, accounts.<domain> otherwise. */
function accountPortal(issuer) {
  const host = new URL(issuer).hostname;
  const dev = /^([a-z0-9-]+)\.clerk\.accounts\.dev$/.exec(host);
  if (dev) return `https://${dev[1]}.accounts.dev`;
  return host.startsWith('clerk.') ? `https://accounts.${host.slice('clerk.'.length)}` : null;
}

/** Where the iPhone app's sign-in ends: its own URL scheme, or the yoke.is address only it can claim
 *  (iOS 17.4 and newer). */
const IPHONE_CALLBACKS = ['is.yoke.ios://oauth/callback', 'https://yoke.is/signed-in/iphone'];

/** A hosted login may resume only this client's authorization, back to an approved native or web
 *  callback, at one of the places Clerk sends it from: the issuer's
 *  authorize endpoints, or the consent page on the issuer's account portal. `mac` is the Mac app's
 *  own client, whose authorizations may return only to the Mac's loopback listener; `web` is the web
 *  app's own client, whose authorizations may return only to the web app's callbacks. With its
 *  consent screen off, a client's sign-in comes back here from `/oauth/authorize/continue`. */
export function resumeUrl(value, issuer, client, mac, web) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error('invalid_resume'); }
  const origin = new URL(issuer).origin;
  const allowed = url.origin === origin
    ? ['/oauth/authorize', '/oauth/authorize-with-immediate-redirect', '/oauth/authorize/continue'].includes(url.pathname)
    : url.origin === accountPortal(issuer) && url.pathname === '/oauth-consent';
  const one = (name) => { const values = url.searchParams.getAll(name); return values.length === 1 ? values[0] : null; };
  const returnsToWeb = ['https://app.yoke.is/oauth/callback', 'https://app-staging.yoke.is/oauth/callback'].includes(one('redirect_uri'));
  // The desktop app's loopback listener (RFC 8252), on whichever port it was given.
  const loopback = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/callback$/.exec(one('redirect_uri') ?? '');
  const returnsToMac = !!loopback && Number(loopback[1]) <= 65535;
  const returnsToApp = returnsToMac || IPHONE_CALLBACKS.includes(one('redirect_uri'));
  const forMac = !!mac && mac !== client && one('client_id') === mac;
  const forWeb = !!web && web !== client && web !== mac && one('client_id') === web;
  if (!allowed || url.protocol !== 'https:' || url.username || url.password ||
      !(forMac ? returnsToMac : forWeb ? returnsToWeb : client && one('client_id') === client) || one('response_type') !== 'code' ||
      // The authorize endpoints redirect only to a registered redirect_uri; the consent page is a web page that could follow one.
      (url.pathname === '/oauth-consent' && url.searchParams.has('redirect_url')) ||
      !(returnsToApp || returnsToWeb))
    throw new Error('invalid_resume');
  return url.href;
}

/** A short code for the console: Clerk's own error code, or one of this page's codes. Never a body. */
export function errorCode(error) {
  const code = error?.errors?.[0]?.code ?? (error instanceof Error ? error.message : undefined);
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'unknown';
}

/** Clerk codes that refuse this page or its SDK, whatever the person typed. */
const BLOCKED = new Set(['action_blocked']);

/** Set just before this page sends the person on, so Clerk's bounce straight back here continues
 *  without asking again. It is used once, for the same session and the same client, within two
 *  minutes: another client's sign-in in this tab still asks, and picks a team where it must. */
const CONTINUE = 'yoke-sign-in-continue';
const clientOf = (next) => (next ? new URL(next).searchParams.get('client_id') : null);
/** What a continue is for: the client `next` resumes, or with nothing to resume this page's own
 *  home. A home whose sign-in uses the relay's own client (`homeClient`, the web app's) counts as that
 *  client, so a Continue on yoke.is carries into the web app's sign-in; no other home does. */
const continueFor = (next, config) => (next ? clientOf(next) : config.homeClient ?? `home:${config.home}`);
function rememberContinue(clerk, next, config) {
  try { sessionStorage.setItem(CONTINUE, JSON.stringify({ session: clerk.session?.id, client: continueFor(next, config), at: Date.now() })); } catch { /* storage off: ask as before */ }
}
function takeContinue(clerk, next, config) {
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(CONTINUE) ?? 'null'); sessionStorage.removeItem(CONTINUE); } catch { return false; }
  const target = continueFor(next, config);
  // A saved continue that names nothing matches nothing: it asks again.
  return !!clerk.session?.id && saved?.session === clerk.session.id && typeof saved.client === 'string' && !!target &&
    saved.client === target && Date.now() - saved.at < 120000;
}

/** Whether `next` resumes one of Yoke's own clients with Clerk's consent screen off (the Mac's, the
 *  web app's). Clerk then shows no team picker and would sign a person in several teams into
 *  whichever one it last used, so this page asks. */
function skipsConsent(next, config) {
  const client = clientOf(next);
  return !!client && client !== config.client && (client === config.mac || client === config.web);
}

/** Ask a person in several teams which one this client signs into, make it the session's active team
 *  (the one Clerk puts in the token), then `proceed`. A failure at either step stays on the list
 *  to try again. Says whether it asked: one team, or none, needs no question. */
async function pickTeam(clerk, root, proceed) {
  const { data } = await clerk.user.getOrganizationMemberships({ pageSize: 100 });
  const teams = data.map((m) => m.organization).filter((o) => o?.id);
  if (teams.length < 2) return false;
  const previous = root.querySelector('form'), form = previous.cloneNode(false);
  previous.replaceWith(form);
  root.querySelector('h1').textContent = 'Which team should Yoke use?';
  const error = root.querySelector('[role="alert"]');
  const current = teams.some((t) => t.id === clerk.organization?.id) ? clerk.organization.id : teams[0].id;
  for (const team of teams) {
    const label = root.createElement('label'), input = root.createElement('input');
    label.className = 'team';
    input.type = 'radio'; input.name = 'team'; input.value = team.id; input.checked = team.id === current;
    label.append(input, team.name || team.id);
    form.append(label);
  }
  const button = root.createElement('button'); button.type = 'submit'; button.textContent = 'Continue'; form.append(button);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true; error.textContent = '';
    try {
      await clerk.setActive({ organization: form.querySelector('input[name="team"]:checked').value });
      await proceed();
    }
    catch { error.textContent = 'Could not continue with that team. Try again.'; }
    finally { button.disabled = false; }
  });
  settle(root);
  return true;
}

/** Whether others can see anything in `name`: the same rule as `personName` in text.ts, which this
 *  page can't import. An email address isn't a name. */
export function usableName(name) {
  if (/[^\s@]+@[^\s@]+/.test(name)) return false;
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(name.replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, ''));
}

/** Ask someone whose account has no name for one, save it, then `proceed`. A name that can't be saved
 *  never keeps them out: they go on without it. Says whether it asked. */
function askName(clerk, root, proceed) {
  const { firstName, lastName, username } = clerk.user;
  if ([[firstName, lastName].filter(Boolean).join(' '), username ?? ''].some(usableName)) return false;
  const previous = root.querySelector('form'), form = previous.cloneNode(false);
  previous.replaceWith(form);
  root.querySelector('h1').textContent = 'What should we call you?';
  const error = root.querySelector('[role="alert"]');
  const label = root.createElement('label'), input = root.createElement('input');
  label.textContent = 'Your name, as others will see it';
  input.name = 'name'; input.required = true; input.setAttribute('autocomplete', 'name');
  label.append(input);
  const button = root.createElement('button'); button.type = 'submit'; button.textContent = 'Continue';
  form.append(label, button);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    const name = input.value.trim().replace(/\s+/g, ' ');
    error.textContent = name.includes('@') && !usableName(name) ? 'Type a name rather than an email address.'
      : !usableName(name) ? 'Type a name people can see.' : [...name].length > 40 ? 'Use at most 40 characters.' : '';
    if (error.textContent) { input.focus(); return; }
    button.disabled = true;
    const [first, ...rest] = name.split(' ');
    try { await clerk.user.update({ firstName: first, lastName: rest.join(' ') }); }
    catch (failure) { console.warn('Yoke sign-in:', errorCode(failure)); }
    try { await proceed(); }
    catch { error.textContent = 'Could not continue. Try again.'; }
    finally { button.disabled = false; }
  });
  settle(root); input.focus();
  return true;
}

/** Set just before this page sends the person to GitHub, so that coming back finishes what they started. */
const GITHUB = 'yoke-sign-in-github', CONNECT = 'yoke-connect-github';
const mark = (key) => { try { sessionStorage.setItem(key, String(Date.now())); } catch { /* storage off: they press once more */ } };
const marked = (key) => { try { return Date.now() - Number(sessionStorage.getItem(key)) < 600000; } catch { return false; } };
const takeMark = (key) => { const was = marked(key); try { sessionStorage.removeItem(key); } catch { /* storage off */ } return was; };
/** The invite's name, kept in this tab while the person is at GitHub: the address given to Clerk leaves
 *  it out, as the name goes to no server. */
const INVITED = 'yoke-sign-in-invited';
const keepInvite = () => {
  const said = marksIn(location.hash).find((part) => part.startsWith('invited='));
  try { if (said) sessionStorage.setItem(INVITED, said); else sessionStorage.removeItem(INVITED); } catch { /* storage off: the page they come back to doesn't name it */ }
};
/** Put it back in the address, or only forget it on the page that connects GitHub, which joins nothing. */
const restoreInvite = (connecting) => {
  let said = null;
  try { said = sessionStorage.getItem(INVITED); sessionStorage.removeItem(INVITED); } catch { /* storage off */ }
  if (said && !connecting && invitedTo(location.hash) === null) history.replaceState(history.state, '', `${location.pathname}${location.search}#${said}`);
};
export function backFromGithub() { return marked(GITHUB); }

/** Whether Clerk has GitHub sign-in on. A self-hosted relay's may not, and Clerk's SDK says so only here. */
const githubOn = (clerk) => clerk.__internal_environment?.userSettings?.social?.oauth_github?.enabled === true;

/** On to GitHub, by the address Clerk gave for it. */
function goToGithub(verification) {
  const to = verification?.externalVerificationRedirectURL;
  if (!to) throw new Error('github_unavailable');
  location.assign(String(to));
}

/** Show the page itself again after "Signing you in…" (see sign-in.html). */
export function settle(root = document) { root.documentElement.classList.remove('resuming'); }

/** Under the heading, why someone signing in on the iPhone is asked, and for which account. */
function sayWhy(next, root) {
  const back = next && new URL(next).searchParams.get('redirect_uri');
  if (!IPHONE_CALLBACKS.includes(back) || root.querySelector('.why')) return;
  const why = root.createElement('p'); why.className = 'why';
  why.style.cssText = 'font-size:14px;line-height:1.45;margin:-16px 0 20px';
  why.textContent = 'To connect your iPhone to your Mac, use the same Yoke account here as on the Mac.';
  root.querySelector('h1').after(why);
}

export function mountExistingSession(clerk, config, root = document) {
  const next = resumeUrl(resumeParam(location.search), config.issuer, config.client, config.mac, config.web);
  sayWhy(next, root);
  const previous = root.querySelector('form'), form = previous.cloneNode(false);
  previous.replaceWith(form);
  const button = root.createElement('button'); button.type = 'submit'; button.textContent = 'Continue'; form.append(button);
  const who = clerk.user.firstName || clerk.user.fullName || clerk.user.primaryEmailAddress?.emailAddress;
  root.querySelector('h1').textContent = `Continue as ${who || 'your signed-in account'}`;
  sayInvited(root, 'Continue to join it with this account.');
  const previousToggle = root.querySelector('.switch'), toggle = previousToggle.cloneNode(false);
  toggle.textContent = 'Use a different account'; previousToggle.replaceWith(toggle);
  const error = root.querySelector('[role="alert"]');
  const go = async (pressed) => {
    if (button.disabled) return;
    button.disabled = true; error.textContent = '';
    try {
      await ensureOrganization(clerk);
      const proceed = async () => {
        // An automatic continue never re-arms itself, so a bounce that keeps coming back stops at this screen.
        if (pressed) rememberContinue(clerk, next, config);
        await clerk.redirectWithAuth(next ?? config.home);
      };
      // An automatic continue comes straight back from answers already given, so only a press asks.
      const onward = async () => {
        if (pressed && skipsConsent(next, config) && await pickTeam(clerk, root, proceed)) return;
        await proceed();
      };
      if (pressed && askName(clerk, root, onward)) return;
      await onward();
    }
    catch { settle(root); error.textContent = 'Could not prepare project access. Try again or use a different account.'; }
    finally { button.disabled = false; }
  };
  form.addEventListener('submit', (event) => { event.preventDefault(); go(true); });
  toggle.addEventListener('click', async (event) => {
    event.preventDefault();
    try { await clerk.signOut(() => {}); location.reload(); }
    catch { error.textContent = 'Could not switch accounts. Try again.'; }
  });
  // Going straight on keeps "Signing you in…" up; otherwise ask.
  if (takeContinue(clerk, next, config)) go(false); else settle(root);
}

function labelled(root, text, name, attrs = {}) {
  const label = root.createElement('label'); label.textContent = text;
  const input = root.createElement('input'); input.name = name; input.required = true;
  for (const [key, value] of Object.entries(attrs)) input.setAttribute(key, value);
  label.append(input); return label;
}

const codeField = (root) => labelled(root, 'Verification code', 'code', { inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxlength: '6' });

export function mountEmailPage(clerk, config, root = document) {
  // Before the page that connects GitHub (`mountConnectGithub`).
  const connecting = config.back !== undefined;
  const returned = takeMark(GITHUB);
  if (returned) restoreInvite(connecting); else settle(root);
  const form = root.querySelector('form'), heading = root.querySelector('h1');
  const toggle = root.querySelector('.switch'), error = root.querySelector('[role="alert"]');
  const protect = { container: root.querySelector('#clerk-protect-check') };
  // A link that says #log-in opens on Log in; the page opens on Sign up otherwise. The mark is read
  // once, so the toggle's reload opens on Sign up, as its label says.
  const marks = marksIn(location.hash);
  let flow = null, result = null, busy = false, signingUp = !marks.includes('log-in') && !connecting, names = false;
  const invite = () => connecting || sayInvited(root, `Sign up or log in to join: use your email address${githubOn(clerk) ? ' or GitHub' : ''}, whether or not you have an account.`);
  if (!returned) invite();
  if (marks.includes('log-in')) {
    const rest = marks.filter((part) => part !== 'log-in').join('&');
    history.replaceState(history.state, '', location.pathname + location.search + (rest && `#${rest}`));
  }
  const next = resumeUrl(resumeParam(location.search), config.issuer, config.client, config.mac, config.web);
  sayWhy(next, root);
  const button = () => form.querySelector('button[type="submit"]');
  const field = (...given) => labelled(root, ...given);
  const submit = (label) => { const b = root.createElement('button'); b.type = 'submit'; b.textContent = label; return b; };
  /** On from a session that has just begun. */
  const enter = async () => {
    const proceed = async () => { rememberContinue(clerk, next, config); await clerk.redirectWithAuth(next ?? config.home); };
    const picking = () => skipsConsent(next, config) && pickTeam(clerk, root, proceed);
    try {
      await ensureOrganization(clerk);
      if (askName(clerk, root, async () => { if (!await picking()) await proceed(); })) return;
      if (await picking()) return;
    }
    catch {
      mountExistingSession(clerk, config, root);
      error.textContent = 'Could not prepare project access. Try again or use a different account.';
      return;
    }
    await proceed();
  };
  /** The sign-up from GitHub that still needs an address, while it does. */
  let unaddressed = null;
  const askEmail = () => {
    flow = null; heading.textContent = 'What\u2019s your email address?';
    error.textContent = 'We\u2019ll send it a code. If it already has a Yoke account, you\u2019ll log in to that one, without GitHub.';
    form.replaceChildren(field('Email address', 'email', { type: 'email', autocomplete: 'email' }), submit('Continue'));
    sayInvited(root, 'Add your email address to join.');
    toggle.textContent = 'Start over'; form.querySelector('input')?.focus();
  };
  const finish = async (value) => {
    result = value;
    if (value.status === 'complete' && value.createdSessionId) {
      unaddressed = null;
      await clerk.setActive({ session: value.createdSessionId });
      await enter(); return;
    }
    const missing = value.missingFields ?? [];
    if (flow.kind === 'sign_up' && missing.includes('email_address') && missing.every((f) => ['email_address', 'first_name', 'last_name'].includes(f))) {
      unaddressed = value; askEmail(); return;
    }
    if (flow.kind === 'sign_up' && missing.length && missing.every((f) => f === 'first_name' || f === 'last_name')) {
      heading.textContent = 'What should we call you?'; names = true; unaddressed = null;
      form.replaceChildren(...missing.map((f) => field(f === 'first_name' ? 'First name' : 'Last name', f, { autocomplete: f === 'first_name' ? 'given-name' : 'family-name' })), submit('Continue'));
      form.querySelector('input')?.focus(); return;
    }
    throw new Error('additional_verification_required');
  };
  const showMode = () => {
    button().textContent = signingUp ? 'Sign up' : 'Log in';
    toggle.textContent = signingUp ? 'or log in' : 'or sign up';
    // Either way an existing account gets a code to log in, so only Log in narrows the heading.
    heading.textContent = connecting ? 'Log in to connect GitHub' : signingUp ? 'Sign up or log in' : 'Log in';
  };
  if (!signingUp) showMode();
  toggle.hidden = connecting;
  const githubFailed = (failure, text) => { console.warn('Yoke sign-in:', errorCode(failure)); error.textContent = text; };
  // Not when connecting: that would make a new account for the GitHub one, which could then not be linked to theirs.
  if (githubOn(clerk) && !connecting) {
    const github = root.createElement('button');
    github.type = 'button'; github.className = 'github'; github.textContent = 'Continue with GitHub';
    github.addEventListener('click', async () => {
      if (busy) return;
      busy = true; github.disabled = true; error.textContent = '';
      const here = location.origin + location.pathname + location.search;
      try {
        const attempt = await passProtectCheck(await clerk.client.signIn.create({ strategy: 'oauth_github', redirectUrl: clerk.buildUrlWithAuth(here), actionCompleteRedirectUrl: here }), protect.container, protect.load);
        mark(GITHUB); keepInvite();
        goToGithub(attempt.firstFactorVerification);
      } catch (failure) { takeMark(GITHUB); githubFailed(failure, 'Could not open GitHub. Try again, or use your email.'); }
      finally { busy = false; github.disabled = false; }
    });
    button().after(github);
  }
  /** Back from GitHub: into the account it signs in to, or a new one when it has none. */
  const resumeGithub = async () => {
    busy = true;
    try {
      if (clerk.user) { await enter(); return; }
      const { signIn, signUp } = clerk.client, seen = signIn.firstFactorVerification;
      if (seen?.status === 'transferable') {
        // Clerk's human check may have to show, so the page can't stay behind "Signing you in…".
        settle(root); heading.textContent = 'Creating your account…'; flow = { kind: 'sign_up' };
        await finish(await passProtectCheck(await signUp.create({ transfer: true }), protect.container, protect.load));
      } else if (signIn.status === 'complete') await finish(signIn);
      else throw new Error(seen?.error?.code ?? 'github_unfinished');
    } catch (failure) {
      flow = null; settle(root); showMode(); invite();
      githubFailed(failure, 'Could not sign in with GitHub. Try again, or use your email.');
    } finally { busy = false; }
  };
  toggle.addEventListener('click', (event) => {
    event.preventDefault(); if (busy) return;
    if (flow && unaddressed) { askEmail(); return; }
    if (flow || unaddressed) { location.reload(); return; }
    signingUp = !signingUp; showMode(); form.querySelector('input')?.focus();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); if (busy || !form.reportValidity()) return;
    busy = true; error.textContent = ''; button().disabled = true;
    try {
      const data = new FormData(form);
      if (names) {
        await finish(await passProtectCheck(await result.update({ firstName: data.get('first_name') || undefined, lastName: data.get('last_name') || undefined }), protect.container, protect.load));
      } else if (flow) {
        await finish(await verifyEmail(flow, String(data.get('code')), protect));
      } else {
        const email = String(data.get('email')).trim();
        flow = await (unaddressed ? addEmail(clerk, unaddressed, email, protect) : beginEmail(clerk, email, protect));
        heading.textContent = 'Check your email';
        root.querySelector('.invited')?.setAttribute('hidden', '');
        form.replaceChildren(codeField(root), submit('Continue'));
        toggle.textContent = 'Use another email'; toggle.hidden = false; form.querySelector('input')?.focus();
      }
    } catch (failure) {
      const code = errorCode(failure);
      console.warn('Yoke sign-in:', code);
      // SDK response bodies can contain identifiers or challenge details; show no raw error.
      // Clerk refusing the page itself is no fault of what the person typed.
      error.textContent = BLOCKED.has(code) ? 'Sign-in is unavailable right now. Try again shortly.' : names ? 'Could not finish signing up. Try again.' : flow ? 'Could not complete sign-in. Check the code and try again.' : 'Could not send a code. Check your email address and try again.';
    } finally { busy = false; if (button()) button().disabled = false; }
  });
  if (returned) void resumeGithub();
}

/** Link a GitHub account to the one signed in, or take it off again. Clerk alone decides that a GitHub
 *  account is theirs: by a sign-in at GitHub that this page starts, and only one GitHub account per Yoke
 *  account. When Clerk wants to know it is still them, it emails a code first. */
export function mountConnectGithub(clerk, config, root = document) {
  const LINK = 'Could not open GitHub. Try again.', UNLINK = 'Could not disconnect GitHub. Try again.';
  const tried = takeMark(CONNECT);
  const heading = root.querySelector('h1'), error = root.querySelector('[role="alert"]');
  /** One step: its heading and words, then its fields and button, or a link when there is nothing to press. */
  const step = ({ title, text, fields = [], label, run, failed, other, follow }) => {
    heading.textContent = title; error.textContent = text;
    const form = root.querySelector('form').cloneNode(false), link = root.querySelector('.switch').cloneNode(false);
    root.querySelector('form').replaceWith(form); root.querySelector('.switch').replaceWith(link);
    const button = root.createElement('button'); button.type = 'submit'; button.textContent = label ?? '';
    if (label) form.append(...fields, button);
    link.hidden = !other; link.textContent = other ?? '';
    let busy = false;
    const doing = (act) => async (event) => {
      event.preventDefault();
      if (busy) return;
      busy = true; button.disabled = true; error.textContent = text;
      try { await act(form); }
      catch (failure) { console.warn('Yoke connect GitHub:', errorCode(failure)); error.textContent = failed; }
      finally { busy = false; button.disabled = false; }
    };
    form.addEventListener('submit', doing(run));
    link.addEventListener('click', doing(follow));
    settle(root); form.querySelector('input')?.focus();
  };
  /** Do `act`; when Clerk first wants to know it is still them, ask for a code and then do it. */
  const sure = async (act, failed) => {
    try { await act(); return; }
    catch (failure) { if (errorCode(failure) !== 'session_reverification_required') throw failure; }
    const { supportedFirstFactors } = await clerk.session.startVerification({ level: 'first_factor' });
    const factor = supportedFirstFactors?.find((f) => f.strategy === 'email_code');
    if (!factor) throw new Error('email_code_unavailable');
    await clerk.session.prepareFirstFactorVerification({ strategy: 'email_code', emailAddressId: factor.emailAddressId });
    const label = root.createElement('label'), input = root.createElement('input');
    label.textContent = 'Verification code'; input.name = 'code'; input.required = true;
    for (const [key, value] of Object.entries({ inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxlength: '6' })) input.setAttribute(key, value);
    label.append(input);
    step({
      title: 'Check your email', text: `To make sure it\u2019s you, type the code we sent to ${factor.safeIdentifier ?? 'your email address'}.`,
      fields: [label], label: 'Continue', failed: 'That didn\u2019t work. Check the code and try again.', other: 'Cancel', follow: () => show(),
      run: async () => {
        const checked = await clerk.session.attemptFirstFactorVerification({ strategy: 'email_code', code: input.value });
        if (checked.status !== 'complete') throw new Error('not_verified');
        // The code is used now, so what fails next says so for itself, on the step that can be tried again.
        try { await sure(act, failed); }
        catch (failure) { console.warn('Yoke connect GitHub:', errorCode(failure)); show(); error.textContent = failed; }
      },
    });
  };
  const connect = async () => {
    const made = await clerk.user.createExternalAccount({ strategy: 'oauth_github', redirectUrl: clerk.buildUrlWithAuth(config.home) });
    mark(CONNECT);
    goToGithub(made.verification);
  };
  function show(text) {
    const { user } = clerk;
    const linked = user.externalAccounts?.find((a) => a.provider === 'github' && a.verification?.status === 'verified');
    const who = user.primaryEmailAddress?.emailAddress ?? 'your Yoke account';
    if (linked) return step({
      title: 'GitHub connected', text: `${linked.username ? `@${linked.username}` : 'Your GitHub account'} is connected to ${who}.`,
      ...(config.back && { label: 'Go to admin', run: () => location.assign(config.back) }),
      failed: UNLINK, other: 'Disconnect GitHub',
      follow: () => sure(async () => { await linked.destroy(); await user.reload(); show(); }, UNLINK),
    });
    if (!githubOn(clerk)) return step({ title: 'GitHub isn\u2019t available', text: 'This server doesn\u2019t offer GitHub sign-in.' });
    step({
      title: 'Connect GitHub', text: text ?? `Connect your GitHub account to ${who}.`, label: 'Connect GitHub', run: () => sure(connect, LINK), failed: LINK,
      other: 'Use a different account', follow: async () => { await clerk.signOut(() => {}); location.reload(); },
    });
  }
  show(tried ? 'GitHub wasn\u2019t connected. If that GitHub account already has a Yoke account of its own, log in with it instead.' : undefined);
}

const SUPPORT = 'Ask for help at yoke.is/support.';

/** The account an app opened the verify page for, or null when the address names none. */
export function accountParam(hash) { return /^#(user_[A-Za-z0-9]+)$/.exec(hash)?.[1] ?? null; }

/** Verify an address already on the account, by a code Clerk emails to it. Clerk alone marks it
 *  verified: the relay is never told. A code typed here, not a link, so that the owner of an address
 *  someone else put on their account can't verify it for them with one click.
 *  `account`: who is signed in to the app, which this browser may not be. */
export function mountVerifyEmail(clerk, account, root = document) {
  settle(root);
  const heading = root.querySelector('h1'), error = root.querySelector('[role="alert"]');
  const protect = { container: root.querySelector('#clerk-protect-check'), existing: true };
  /** One step: its heading, what it says, its fields and button, and the link under them. */
  const step = ({ title, text = '', fields = [], label, run, failed, link, follow }) => {
    heading.textContent = title; error.textContent = text;
    const previous = root.querySelector('form'), form = previous.cloneNode(false);
    previous.replaceWith(form);
    const previousLink = root.querySelector('.switch'), other = previousLink.cloneNode(false);
    previousLink.replaceWith(other);
    other.hidden = !link; other.textContent = link ?? '';
    let busy = false;
    const doing = async (act, problem) => {
      if (busy) return;
      busy = true; error.textContent = '';
      const button = form.querySelector('button'); if (button) button.disabled = true;
      try { await act(form); }
      catch (failure) {
        const code = errorCode(failure);
        console.warn('Yoke verify email:', code);
        error.textContent = code === 'no_account' ? `No Yoke account logs in with that address. ${SUPPORT}` : problem;
      } finally { busy = false; if (button) button.disabled = false; }
    };
    other.addEventListener('click', (event) => { event.preventDefault(); void doing(follow, 'That didn\u2019t work. Try again.'); });
    form.addEventListener('submit', (event) => { event.preventDefault(); if (form.reportValidity()) void doing(run, failed); });
    if (!label) return;
    const button = root.createElement('button'); button.type = 'submit'; button.textContent = label;
    form.append(...fields, button);
    form.querySelector('input')?.focus();
  };
  const verifiedText = (a) => `${a.emailAddress} is verified. Go back to Yoke and choose Refresh balance in Settings, under Credits.`;
  const switchAccount = async () => { await clerk.signOut(() => {}); logIn(); };

  function logIn() {
    step({
      title: 'Log in to verify your email', fields: [labelled(root, 'Email address', 'email', { type: 'email', autocomplete: 'email' })], label: 'Log in',
      failed: 'Could not send a code. Check your email address and try again.',
      run: async (form) => {
        const flow = await beginEmail(clerk, String(new FormData(form).get('email')).trim(), protect);
        step({
          title: 'Check your email', fields: [codeField(root)], label: 'Continue', failed: 'Could not log in. Check the code and try again.',
          run: async (codes) => {
            const done = await verifyEmail(flow, String(new FormData(codes).get('code')), protect);
            if (done.status !== 'complete' || !done.createdSessionId) throw new Error('additional_verification_required');
            await clerk.setActive({ session: done.createdSessionId });
            choose();
          },
          link: 'Use another email', follow: async () => logIn(),
        });
      },
    });
  }

  function choose() {
    const { user } = clerk;
    if (!user) return logIn();
    const addresses = user.emailAddresses ?? [];
    if (account && user.id !== account) {
      const who = user.primaryEmailAddress?.emailAddress ?? 'another account';
      return step({ title: 'Use the account you use in Yoke', text: `This browser is logged in as ${who}, which isn\u2019t the account Yoke is using.`, label: 'Use a different account', failed: 'Could not switch accounts. Try again.', run: switchAccount });
    }
    // One verified address is what credits need, whichever it is.
    const verified = addresses.find((a) => a.verification?.status === 'verified');
    if (verified) return step({ title: 'Your email is verified', text: verifiedText(verified) });
    const address = addresses.find((a) => a.id === user.primaryEmailAddressId) ?? addresses[0];
    if (!address) return step({ title: 'No email address to verify', text: `Your Yoke account has no email address. ${SUPPORT}` });
    const send = async () => {
      await address.prepareVerification({ strategy: 'email_code' });
      step({
        title: 'Check your email', text: `We sent a code to ${address.emailAddress}.`, fields: [codeField(root)], label: 'Verify',
        failed: 'Could not verify your email. Check the code and try again.',
        run: async (form) => {
          const done = await address.attemptVerification({ code: String(new FormData(form).get('code')) });
          if (done?.verification?.status !== 'verified') throw new Error('not_verified');
          step({ title: 'Your email is verified', text: verifiedText(address) });
        },
        link: 'Send a new code', follow: send,
      });
    };
    step({
      title: 'Verify your email address', text: `We\u2019ll send a code to ${address.emailAddress}.`, label: 'Send code',
      failed: 'Could not send a code. Try again in a minute.', run: send, link: 'Use a different account', follow: switchAccount,
    });
  }

  choose();
}
