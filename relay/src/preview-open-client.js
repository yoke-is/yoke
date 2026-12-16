/** Keep browser sign-in on the relay origin. Only the scoped preview grant crosses to the site. */
export async function openPreview(clerk, config, options = {}) {
  const storage = options.storage ?? sessionStorage;
  const location = options.location ?? window.location;
  const status = options.status ?? document.querySelector('[role="status"]');
  const now = options.now ?? Date.now;
  const fetcher = options.fetch ?? fetch;
  const login = config.origin + '/preview/' + config.name;
  const explain = (text) => {
    status.textContent = text + ' ';
    const link = status.ownerDocument.createElement('a');
    link.href = login; link.textContent = 'Sign in'; status.append(link);
  };
  try {
    await clerk.load();
    const key = 'yoke-preview-login:' + config.name;
    if (!clerk.session) {
      const previous = Number(storage.getItem(key));
      if (now() - previous < 60_000) { explain('Sign in to continue to this preview.'); return; }
      storage.setItem(key, String(now())); location.replace(login); return;
    }
    storage.removeItem(key);
    const token = await clerk.session.getToken();
    const response = await fetcher('/api/preview-grants/' + config.name, { method: 'POST', headers: { authorization: 'Bearer ' + token } });
    if (!response.ok) throw Error('preview_refused');
    const grant = await response.json();
    const url = new URL(grant.url);
    if (url.protocol !== 'https:' || url.username || url.password || typeof grant.token !== 'string') throw Error('invalid_preview');
    url.pathname = '/__yoke/access'; url.search = ''; url.hash = '';
    url.searchParams.set('grant', grant.token); location.replace(url.href);
  } catch { explain("Couldn't open this preview. Try again or ask the project's host for access."); }
}
