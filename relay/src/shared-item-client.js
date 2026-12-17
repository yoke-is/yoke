const main = document.querySelector('main');
const status = document.querySelector('[role="status"]');
const title = document.querySelector('h1');
const content = document.querySelector('article');
const actions = document.querySelector('nav');
const join = document.querySelector('dialog');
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
  retireReply();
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
    return showUnavailable('Ask the person who sent the link to admit you to the project.');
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
  if (member === true) retireReply('Your draft is kept here to copy. To post it, open this item in Yoke.');
  else offerReply(key, !!token);
  const target = itemTarget(item);
  if (!target) return;
  // Yoke for Mac is signed in with its own account and opens the item only in a project it has, so
  // whoever is signed in on this page, or no one, it goes straight there.
  offerApp(target);
  if (!main.dataset.webApp) return;
  if (member === true) linkTo(main.dataset.webApp + '/#' + target, 'Open in browser');
  else if (!token) offerSignIn(key, false);
  else status.textContent = 'This account isn\'t a project member, so it can\'t open this item in the browser.';
}

function offerApp(target) {
  const link = linkTo('yoke://shared-item?' + target, 'Open in app', false);
  link.className = 'primary';
  link.title = 'Open this item in Yoke for Mac';
  const opening = 'Opening in Yoke for Mac… If it doesn\'t open, get Yoke for Mac at yoke.is.';
  // The app taking focus is the only sign it opened; the note goes then.
  const opened = () => { if (status.textContent === opening) status.textContent = ''; };
  link.addEventListener('click', () => {
    status.textContent = opening;
    window.removeEventListener('blur', opened);
    window.addEventListener('blur', opened, { once: true });
  });
}

let signIn = null;

/** Where to sign in so the session comes back to this tab. Every sign-in link shares one channel,
 *  and the first session it brings reads the item again with it. */
function signInHref(key) {
  if (!signIn) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    const channel = new BroadcastChannel('yoke-item-share:' + id);
    signIn = { id, channel };
    let taken = false;
    channel.addEventListener('message', async event => {
      const token = event.data?.token;
      if (taken || typeof token !== 'string' || !token) return;
      taken = true;
      signIn = null;
      for (const link of document.querySelectorAll('a[data-sign-in]')) link.remove();
      if (join.open) join.close();
      status.textContent = 'Opening shared item…';
      try { await readItem(key, token); }
      catch { showUnavailable(); }
      // The sign-in tab is the one in front: it shows what this tab now offers, or why not.
      const links = [...actions.querySelectorAll('a:not([data-sign-in])')]
        .map(link => ({ label: link.textContent, href: link.getAttribute('href') }));
      channel.postMessage({ done: { links, note: status.textContent } });
      channel.close();
    });
    window.addEventListener('pagehide', () => channel.close(), { once: true });
  }
  return '/s/auth/' + signIn.id;
}

function offerSignIn(key, required) {
  const link = linkTo(signInHref(key), required ? 'Sign in to Yoke' : 'Open in browser');
  link.dataset.signIn = '';
  if (required) status.textContent = 'Only project members can view this item. Sign in in the new tab, then return here.';
  else link.addEventListener('click', () => {
    status.textContent = 'Sign in in the new tab, then return here.';
  });
}

/** A reply box for a reader who isn't a member. Posting takes membership, so Post explains how to
 *  join instead of sending anything; what they typed stays in the box. */
function offerReply(key, signedIn) {
  let reply = document.querySelector('.reply');
  let draft = '';
  if (reply?.querySelector('textarea').readOnly) {
    // Kept read-only after a member read; this reader can't post here either, but may join.
    draft = reply.querySelector('textarea').value;
    reply.remove();
    reply = null;
  }
  if (!reply) {
    reply = document.createElement('div');
    reply.className = 'reply';
    const box = document.createElement('textarea');
    box.value = draft;
    box.rows = 3;
    box.placeholder = 'Write a reply…';
    box.setAttribute('aria-label', 'Reply');
    const post = document.createElement('button');
    post.type = 'button';
    post.textContent = 'Post';
    reply.append(box, post);
    content.after(reply);
  }
  reply.querySelector('button').onclick = () => askToJoin(key, signedIn);
}

/** Takes the reply box away once this page can't post. A draft in it stays, read-only, with `note`. */
function retireReply(note = 'Your draft is kept here to copy.') {
  if (join.open) join.close();
  const reply = document.querySelector('.reply');
  if (!reply) return;
  const box = reply.querySelector('textarea');
  if (!box.value.trim()) return reply.remove();
  box.readOnly = true;
  const said = document.createElement('p');
  said.id = 'reply-note';
  said.textContent = note;
  box.setAttribute('aria-describedby', said.id);
  reply.replaceChildren(box, said);
}

function askToJoin(key, signedIn) {
  const heading = document.createElement('h2');
  heading.id = 'join-title';
  heading.textContent = 'Join this project to take part';
  const why = document.createElement('p');
  const choices = document.createElement('div');
  choices.className = 'choices';
  if (signedIn) {
    why.textContent = 'This account isn\'t a member of the project. Ask the person who sent you this link to add you, then open this item in Yoke to reply.';
  } else {
    why.textContent = 'Only project members can post here. Sign up for Yoke, or log in if you already have an account.';
    const signUp = document.createElement('a');
    signUp.className = 'primary';
    signUp.textContent = 'Sign up';
    signUp.href = signInHref(key);
    const logIn = document.createElement('a');
    logIn.className = 'quiet';
    logIn.textContent = 'Log in';
    logIn.href = signInHref(key) + '#log-in';
    for (const link of [signUp, logIn]) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.addEventListener('click', () => {
        join.close();
        status.textContent = 'Finish in the new tab, then return here.';
      });
    }
    choices.append(signUp, logIn);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'quiet';
  close.textContent = 'Not now';
  close.addEventListener('click', () => join.close());
  choices.append(close);
  join.replaceChildren(heading, why, choices);
  join.showModal();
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
