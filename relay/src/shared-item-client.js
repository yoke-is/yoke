const main = document.querySelector('main');
const status = document.querySelector('[role="status"]');
const title = document.querySelector('h1');
const content = document.querySelector('article');
const actions = document.querySelector('nav');
const unavailable = 'This shared item is unavailable. Ask the person who sent the link for a new one.';

function decodeBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

function itemTarget({ kind, id }) {
  if (typeof id !== 'string' || id.length > 128) return null;
  const valid = kind === 'message' ? /^[A-Za-z0-9_-]+(?:#[0-9]+)?$/ : /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
  return valid.test(id) ? new URLSearchParams({ room: main.dataset.room, kind, id }) : null;
}

function linkTo(href, label, newTab = true) {
  const link = document.createElement('a');
  link.href = href;
  link.rel = 'noopener noreferrer';
  if (newTab) link.target = '_blank';
  link.textContent = label;
  actions.append(link);
  return link;
}

function showUnavailable(message = unavailable) {
  title.textContent = 'Shared item';
  content.textContent = '';
  content.hidden = true;
  actions.replaceChildren();
  status.textContent = message;
}

async function readItem(key, token) {
  const response = await fetch(main.dataset.item, {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  if (response.status === 401 && !token) return offerSignIn(key, true);
  if (response.status === 403 && token && (await response.json()).error === 'not_member') {
    return showUnavailable('Switch accounts or ask the person who sent the link to admit you to the project.');
  }
  if (!response.ok) throw new Error();

  const { sealed, member } = await response.json();
  const bytes = decodeBase64Url(sealed);
  if (bytes.length <= 28) throw new Error(); // An AES-GCM nonce and tag surround the item.
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12));
  const item = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  if (!item || !['message', 'task', 'epic'].includes(item.kind) || typeof item.title !== 'string' ||
      typeof item.text !== 'string') throw new Error();

  title.textContent = item.title || 'Shared ' + item.kind;
  content.textContent = item.text;
  content.hidden = false;
  status.textContent = '';
  actions.replaceChildren();
  const target = itemTarget(item);
  if (!target) return;
  if (member === true) {
    if (main.dataset.webApp) linkTo(main.dataset.webApp + '/#' + target, 'Open in browser');
    linkTo('yoke://shared-item?' + target, 'Open in Yoke for Mac', false);
  } else if (!token) offerSignIn(key, false);
  else status.textContent = 'Sign in with a project member account to open this item in Yoke.';
}

function offerSignIn(key, required) {
  const channelId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const channel = new BroadcastChannel('yoke-item-share:' + channelId);
  const link = linkTo('/s/auth/' + channelId, required ? 'Sign in to Yoke' : 'Open in project');
  if (required) status.textContent = 'Only project members can view this item. Sign in in the new tab, then return here.';
  else link.addEventListener('click', () => {
    status.textContent = 'Sign in in the new tab, then return here.';
  });
  channel.addEventListener('message', async event => {
    const token = event.data?.token;
    if (typeof token !== 'string' || !token) return;
    channel.close();
    link.remove();
    status.textContent = 'Opening shared item…';
    try { await readItem(key, token); }
    catch { showUnavailable(); }
  });
  window.addEventListener('pagehide', () => channel.close(), { once: true });
}

async function openSharedItem() {
  const encoded = /^#k=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
  // The key stays in this tab, which never loads Clerk or sends the fragment.
  try {
    const bytes = decodeBase64Url(encoded);
    if (bytes.length !== 32) throw new Error();
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['decrypt']);
    await readItem(key);
  } catch { showUnavailable(); }
}

void openSharedItem();
