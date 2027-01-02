/** Keep browser sign-in on the relay origin. Only the scoped preview grant crosses to the site. */
export async function openPreview(clerk, config, options = {}) {
  const storage = options.storage ?? sessionStorage;
  const location = options.location ?? window.location;
  const status = options.status ?? document.querySelector('[role="status"]');
  const now = options.now ?? Date.now;
  const fetcher = options.fetch ?? fetch;
  let login = config.origin + '/preview/' + config.name;
  const returnKey = 'yoke-preview-return:' + config.name;
  const linkKey = 'yoke-preview-link:' + config.name;
  const stateKey = 'yoke-preview-state:' + config.name;
  const explain = (text) => {
    status.textContent = text + ' ';
    const link = status.ownerDocument.createElement('a');
    link.href = login; link.textContent = 'Sign up or log in'; status.append(link);
  };
  const refused = "Couldn't open this preview. Try again or ask the project's owner for access.";
  let returnTo = '/';
  const ask = async (link) => {
    const token = await clerk.session.getToken();
    const state = storage.getItem(stateKey);
    return fetcher('/api/preview-grants/' + config.name, { method: 'POST', headers: { authorization: 'Bearer ' + token }, ...((link || state) && { body: JSON.stringify({ ...(link && { link }), ...(state && { state }) }) }) });
  };
  const enter = async (response) => {
    storage.removeItem(linkKey); storage.removeItem(stateKey);
    const grant = await response.json();
    const url = new URL(grant.url);
    if (url.protocol !== 'https:' || url.username || url.password || typeof grant.token !== 'string') throw Error('invalid_preview');
    url.pathname = '/__yoke/access'; url.search = ''; url.hash = '';
    url.searchParams.set('grant', grant.token);
    if (returnTo !== '/') url.searchParams.set('return', returnTo);
    storage.removeItem(returnKey);
    location.replace(url.href);
  };
  // Using a link puts this account on the product's list, so it takes a press: arriving here,
  // signing in or being redirected never sends it. The page can't tell which kind of link this is
  // without trusting the address, which its maker could change, so it says what either kind shows.
  const offer = () => {
    const button = status.ownerDocument.createElement('button');
    button.type = 'button'; button.textContent = 'Open';
    button.addEventListener('click', async () => {
      button.disabled = true; status.textContent = 'Opening your preview…';
      const response = await ask(storage.getItem(linkKey)).catch(() => null);
      if (response?.ok) {
        button.remove();
        await enter(response).catch(() => explain(refused));
      } else if (response?.status === 403) {
        button.remove(); storage.removeItem(linkKey);
        status.textContent = 'This link no longer works. Ask for a new one.';
      } else {
        status.textContent = "Couldn't open it just now. Try again.";
        button.disabled = false; button.focus();
      }
    });
    status.textContent = "Your Yoke account stays on this product's list until its owner removes it. They'll see that this link was used and, if it was made for several people, the name on your Yoke account.";
    status.after(button);
  };
  try {
    await clerk.load();
    const remembered = storage.getItem(returnKey); storage.removeItem(returnKey);
    const requested = config.returnTo ?? new URLSearchParams((location.hash ?? '').slice(1)).get('return') ?? remembered;
    try {
      const target = new URL(requested ?? '/', 'https://preview.invalid');
      if (requested?.startsWith('/') && target.origin === 'https://preview.invalid' && !target.pathname.startsWith('//') && target.pathname !== '/__yoke/access') returnTo = target.pathname + target.search + target.hash;
    } catch {}
    if (returnTo !== '/') {
      const url = new URL(login); url.hash = new URLSearchParams({ return: returnTo }).toString(); login = url.href;
    }
    const key = 'yoke-preview-login:' + config.name;
    if (!clerk.session) {
      const previous = Number(storage.getItem(key));
      if (now() - previous < 60_000) { explain('Sign up or log in to continue to this preview.'); return; }
      storage.setItem(key, String(now())); location.replace(login); return;
    }
    storage.removeItem(key);
    const response = await ask();
    if (response.status === 403 && storage.getItem(linkKey)) { offer(); return; }
    if (!response.ok) throw Error('preview_refused');
    await enter(response);
  } catch { explain(refused); }
}
