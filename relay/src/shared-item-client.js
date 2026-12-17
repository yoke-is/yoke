const main = document.querySelector('main');
const status = document.querySelector('[role="status"]');
const title = document.querySelector('h1');
const content = document.querySelector('article');
const actions = document.querySelector('nav');
const join = document.querySelector('dialog');
const unavailable = 'This shared item is unavailable. Ask the person who sent the link for a new one.';
const REQUESTED = 'Requested: the owners will see it in Yoke.';
const WAITING = 'Waiting for the owner to let you in.';

/** A signed-in reader who isn't a member: their session, where they stand with the project (`none`,
 *  `requested` or `waiting`, or null before it is read), and whether a Request to join waits on a
 *  fresh sign-in because the session had expired. */
const asker = { token: null, standing: null, retry: false };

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

let currentKey = null;

async function readItem(key, token) {
  currentKey = key;
  const response = await fetch(main.dataset.item, {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  if (response.status === 401 && !token) return offerSignIn(key, true);
  if (response.status === 403 && token && (await response.json()).error === 'not_member') {
    showUnavailable('Ask the person who sent the link to admit you to the project, or request to join.');
    return offerRequest(token, true);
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
  if (member !== true && token) void offerRequest(token, false);
  const target = itemTarget(item);
  if (!target) return;
  // Yoke for Mac is signed in with its own account and opens the item only in a project it has, so
  // whoever is signed in on this page, or no one, it goes straight there.
  offerApp(target);
  if (!main.dataset.webApp) return;
  if (member === true) linkTo(main.dataset.webApp + '/#' + target, 'Open in browser');
  else if (!token) offerSignIn(key, false);
  else if (!standingNote()) status.textContent = 'This account isn\'t a project member, so it can\'t open this item in the browser.';
}

const joinPath = () => main.dataset.item + '/join';

const MEMBER = 'This account is already in the project. Open this item in Yoke.';

function standingNote() {
  return { requested: REQUESTED, waiting: WAITING, member: MEMBER }[asker.standing] ?? '';
}

/** Where this session's reader stands: `{ standing }`, null when the relay named none we know, or
 *  undefined when it couldn't be asked. */
async function readStanding(token) {
  try {
    const response = await fetch(joinPath(), {
      cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { authorization: 'Bearer ' + token },
    });
    if (!response.ok) return undefined;
    const { status: standing } = await response.json();
    return { standing: ['none', 'requested', 'waiting', 'member'].includes(standing) ? standing : null };
  } catch {
    return undefined;
  }
}

/** Read where a signed-in reader who isn't a member stands, and send a Request to join that waited
 *  on this sign-in. `button` puts Request to join beside the links, for a reader with no reply box. */
async function offerRequest(token, button) {
  // Another account starts from nothing known. The same one keeps what was known while the relay
  // can't be asked; Request to join stays on offer then, and the relay keeps one request per account.
  if (asker.token !== token) asker.standing = null;
  asker.token = token;
  const read = await readStanding(token);
  if (asker.token !== token) return;
  if (read) asker.standing = read.standing;
  if (standingNote()) status.textContent = standingNote();
  if (asker.retry && !standingNote()) {
    asker.retry = false;
    status.textContent = await requestToJoin();
  }
  if (button && !standingNote()) {
    const ask = document.createElement('button');
    ask.type = 'button';
    ask.className = 'primary';
    ask.textContent = 'Request to join';
    ask.addEventListener('click', async () => {
      ask.disabled = true;
      status.textContent = await requestToJoin();
      if (standingNote()) ask.remove();
      else ask.disabled = false;
    });
    actions.append(ask);
  }
}

/** Ask the owners to let this reader in. Returns what to tell them. An expired session sends them
 *  to sign in again, and the request goes once it comes back. */
async function requestToJoin() {
  let response;
  try {
    response = await fetch(joinPath(), {
      method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { authorization: 'Bearer ' + asker.token },
    });
  } catch {
    return 'Couldn\'t send the request. Check your connection and try again.';
  }
  const { error } = response.ok ? {} : await response.json().catch(() => ({}));
  if (response.ok) {
    asker.standing = 'requested';
    return REQUESTED;
  }
  if (response.status === 401) {
    asker.retry = true;
    // One link, where the reader can reach it: in the prompt while it is open, which makes the
    // page behind it inert.
    for (const old of document.querySelectorAll('a[data-again]')) old.remove();
    const again = linkTo(signInHref(currentKey), 'Sign in again');
    again.dataset.signIn = '';
    again.dataset.again = '';
    if (join.open) join.querySelector('.choices')?.prepend(again);
    return 'Your sign-in here expired. Sign in again in the new tab, and the request goes then.';
  }
  // Listed already: whether admitted or still waiting for the owner, the relay says on a read.
  if (error === 'already_member') {
    const read = await readStanding(asker.token);
    if (read?.standing === 'member' || read?.standing === 'waiting') asker.standing = read.standing;
    return standingNote() || 'This account is already listed in the project. Open this item in Yoke once the owner lets you in.';
  }
  if (error === 'is_host') return 'You host this project. Open this item in Yoke.';
  if (error === 'requests_full') return 'The owners have too many requests waiting. Ask the person who sent you this link to add you.';
  if (error === 'rate_limited') return 'Too many requests to join from this network. Try again later.';
  if (response.status === 404) return unavailable;
  return 'Couldn\'t send the request. Try again.';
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
  if (signedIn && standingNote()) {
    why.textContent = asker.standing === 'member' ? MEMBER : standingNote() + ' Once you\'re in, open this item in Yoke to reply.';
  } else if (signedIn) {
    why.textContent = 'This account isn\'t a member of the project. Request to join and the owners will see it in Yoke, or ask the person who sent you this link to add you.';
    const ask = document.createElement('button');
    ask.type = 'button';
    ask.className = 'primary';
    ask.textContent = 'Request to join';
    ask.addEventListener('click', async () => {
      ask.disabled = true;
      why.textContent = await requestToJoin();
      status.textContent = standingNote() || status.textContent;
      if (standingNote()) ask.remove();
      else ask.disabled = false;
    });
    choices.append(ask);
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
  close.addEventListener('click', () => {
    dismissJoin();
    join.close();
  });
  choices.append(close);
  join.replaceChildren(heading, why, choices);
  join.showModal();
}

/** The reader turned the prompt down (Not now, or Esc): a request waiting on a fresh sign-in goes
 *  with it. Sign-in closes the prompt too, but that keeps the request. */
function dismissJoin() {
  asker.retry = false;
  for (const again of document.querySelectorAll('a[data-again]')) again.remove();
}
join.addEventListener('cancel', dismissJoin);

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
