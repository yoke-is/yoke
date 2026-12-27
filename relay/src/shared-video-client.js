import { claims, decodeBase64Url, freshSession, lastsAnother, renewFrom } from './shared-link-session.js';

const main = document.querySelector('main');
const status = document.querySelector('[role="status"]');
const title = document.querySelector('h1');
const actions = document.querySelector('nav');
const video = document.querySelector('video');
const progress = document.querySelector('progress');
const banner = document.querySelector('.banner');

/** As the Mac seals it (VIDEO_CHUNK in videoLinks.ts): 1 MiB of video a chunk, each under a nonce of
 *  its own, bound to its place among them, so none can be swapped, dropped or repeated. */
const CHUNK = 1024 * 1024;
const AT_ONCE = 4;
const words = new TextEncoder();

/** What the relay answered when it won't serve: `status`, and its `code`. */
class Refused extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

let key = null;
let token = null;
/** The opened description, and each chunk opened so far, kept through a fresh sign-in. */
let about = null;
let chunks = [];
/** One renewal at a time, shared by the reads that wait on it. */
let renewing = null;

async function open(sealed, bound) {
  if (sealed.length <= 28) throw new Error();
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: words.encode(bound) }, key, sealed.subarray(12));
}

async function ask(path) {
  // A session lasts about a minute, less than a long video can take to load.
  if (token && !lastsAnother(token, 10)) {
    renewing ??= freshSession().finally(() => { renewing = null; });
    const fresh = await renewing;
    if (fresh && claims(fresh)?.sub === claims(token)?.sub) token = fresh;
  }
  const response = await fetch(main.dataset.video + path, {
    cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  if (response.ok) return response;
  throw new Refused(response.status, (await response.json().catch(() => ({}))).error);
}

async function describe() {
  const { sealed } = await (await ask('')).json();
  const read = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await open(decodeBase64Url(sealed), 'yoke video v1 about')));
  if (typeof read?.title !== 'string' || !Number.isSafeInteger(read.bytes) || read.bytes < 1) throw new Error();
  about = read;
  // The size sealed with the title, not the relay's word, says how many chunks make the whole video.
  chunks = new Array(Math.ceil(read.bytes / CHUNK)).fill(null);
  title.textContent = read.title.trim() || 'Shared video';
  document.title = title.textContent + ' · Yoke';
  banner.querySelector('.project').textContent = typeof read.project === 'string' ? read.project.trim().slice(0, 80) : '';
}

async function load() {
  const waiting = chunks.flatMap((chunk, n) => (chunk ? [] : [n]));
  const show = () => {
    const held = chunks.filter(Boolean).length;
    progress.max = chunks.length;
    progress.value = held;
    progress.hidden = false;
    status.textContent = `Loading the video: ${Math.floor((held / chunks.length) * 100)}%`;
  };
  show();
  let failed = false;
  const one = async () => {
    for (let n = waiting.shift(); n !== undefined && !failed; n = waiting.shift()) {
      try {
        const sealed = new Uint8Array(await (await ask('/chunks/' + n)).arrayBuffer());
        chunks[n] = new Blob([await open(sealed, `yoke video v1 ${n} of ${chunks.length}`)]);
      } catch (error) {
        failed = true;
        throw error;
      }
      if (!failed) show();
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, one));
  const whole = new Blob(chunks, { type: 'video/mp4' });
  if (whole.size !== about.bytes) throw new Error();
  video.src = URL.createObjectURL(whole);
  video.hidden = false;
  progress.hidden = true;
  status.textContent = '';
}

function button(label, act) {
  const made = document.createElement('button');
  made.type = 'button';
  made.textContent = label;
  made.addEventListener('click', act);
  actions.append(made);
}

/** A sign-in in a tab of its own, whose session comes back to this one. */
function offerSignIn(label) {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  const channel = new BroadcastChannel('yoke-item-share:' + id);
  let taken = false;
  channel.addEventListener('message', async event => {
    const session = event.data?.token;
    if (taken || typeof session !== 'string' || !session) return;
    taken = true;
    token = session;
    renewFrom(channel);
    // Answered before the video loads, so that tab can renew the session meanwhile.
    channel.postMessage({ done: { note: 'Return to the video tab. Keep this tab open until the video has loaded.' } });
    await start();
  });
  window.addEventListener('pagehide', () => channel.close(), { once: true });
  const link = document.createElement('a');
  link.href = '/s/auth/' + id;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = label;
  actions.append(link);
}

function refused(error) {
  progress.hidden = true;
  const code = error instanceof Refused ? error.code : null;
  if (error instanceof Refused && error.status === 401) {
    status.textContent = token ? 'Your sign-in here expired. Log in again in the new tab, then return here.'
      : 'Only project members can watch this video. Sign up or log in in the new tab, then return here.';
    offerSignIn(token ? 'Log in again' : 'Sign up or log in');
  } else if (code === 'not_member') {
    status.textContent = 'This account isn\'t a member of the project. Ask the person who sent the link to add you.';
    offerSignIn('Use another account');
  } else if (code === 'video_day_limit') {
    // Of all their links, not this one alone. What has loaded is kept. Members have a share of their own,
    // which one whose session here has ended is no longer counted in.
    const signedIn = token && lastsAnother(token, 0);
    status.textContent = 'Videos from this person have loaded as often as they can today. ' +
      (signedIn ? 'Try again tomorrow.' : 'Try again tomorrow, or log in if you\'re a project member.');
    button('Try again', () => void start());
    if (!signedIn) offerSignIn(token ? 'Log in again' : 'Log in');
  } else if (error instanceof TypeError || (error instanceof Refused && error.status >= 500)) {
    // The network or the relay, not the link: what has loaded is kept.
    status.textContent = 'Couldn\'t load the video. Check your connection and try again.';
    button('Try again', () => void start());
  } else {
    title.textContent = 'Shared video';
    chunks = [];
    status.textContent = 'This video is unavailable. Ask the person who sent the link for a new one.';
  }
}

async function start() {
  actions.replaceChildren();
  status.textContent = 'Opening shared video…';
  try {
    if (!about) await describe();
    await load();
  } catch (error) {
    refused(error);
  }
}

// The key stays in this tab, which never loads Clerk or sends the fragment.
try {
  const bytes = decodeBase64Url(/^#k=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1]);
  key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt']);
} catch {
  refused(null);
}
if (key) void start();
