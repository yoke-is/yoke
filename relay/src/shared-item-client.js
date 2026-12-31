import { claims, decodeBase64Url, encodeBase64Url, freshSession, lastsAnother, renewFrom } from './shared-link-session.js';
const main = document.querySelector('main');
const status = document.querySelector('[role="status"]');
const title = document.querySelector('h1');
const content = document.querySelector('article');
const actions = document.querySelector('nav');
const join = document.querySelector('dialog');
const banner = document.querySelector('.banner');
const unavailable = 'This shared item is unavailable. Ask the person who sent the link for a new one.';
const REQUESTED = 'Requested: the owner and Admins will see it in Yoke.';
const WAITING = 'Waiting for the owner to let you in.';
const NAME_FIRST = 'Add your name on the shared item page to send the request.';
const NO_NAME = 'The request wasn\'t sent: this account has no name yet. Request to join again to add one.';
const BAD_NAME = 'Type a name people can see, up to 40 characters and not an email address.';

/** A signed-in reader who isn't a member: their session, where they stand with the project (`none`,
 *  `requested` or `waiting`, or null before it is read), and whether a Request to join waits on a
 *  fresh sign-in because the session had expired, its standing's read while one is under way, how
 *  many times the reader closed the join prompt, and the name they last typed there. */
const asker = { token: null, standing: null, retry: false, reading: null, dismissals: 0, typed: '' };

/** Whether the item was redacted on the host's Mac (its snapshot says `floor` or `full`): only then are
 *  placeholders in its words drawn as blurs, so no one can forge one in a link that hides nothing. */
let blurred = false;
/** Whether the item's tasks and epics go by aliases (`hidden-1`), as a link for anyone with Hide
 *  sensitive data on seals them: their pills say `task-•••` and open nothing in the app. */
let hiddenIds = false;
const isHidden = id => hiddenIds && /^hidden-[0-9]{1,4}$/.test(id);
/** The id of the item this page shows: only it can be opened by the page's own link. */
let ownId = null;
/** The project's name as the snapshot gives it, or '' when it gives none. */
let projectName = '';

/** What a reply is about on an audit log's page, whose item comes as a message with one of these ids
 *  (`audit_page_id` in item_shares.rs). */
const AUDIT = { 'audit:log': 'Reply on the shared audit log', 'audit:entry': 'Reply on a shared audit log entry' };

/** A run of the item's words as the page shows them: placeholders as blurs when the item was
 *  redacted. `redactedParts` is `src/redactedText.ts`, which the relay puts before this script. */
const shown = text => (blurred && text.includes('\uE000') ? redactedParts(text, document) : [text]);

function itemTarget({ kind, id }) {
  if (typeof id !== 'string' || id.length > 128) return null;
  // The app finds a task or epic sealed under an alias by its link, which its host keeps.
  if (kind !== 'message' && isHidden(id)) {
    if (id !== ownId) return null;
    const share = main.dataset.item?.split('/').pop();
    return share && /^[A-Za-z0-9_-]{1,64}$/.test(share) ? new URLSearchParams({ room: main.dataset.room, kind, share }) : null;
  }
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
  clearPanel();
  actions.replaceChildren();
  // Whoever could post here before no longer can, so a reply waiting on a sign-in ends too.
  session = null;
  postAfterSignIn = false;
  retireReply();
  status.textContent = message;
}

let currentKey = null;
/** The link's key as the fragment gave it, for the key of a member's full copy. */
let linkBytes = null;

/** Opens a sealed item and checks it is one; `bound` is what it was sealed beside, if anything. */
async function openItem(key, sealed, bound) {
  const bytes = decodeBase64Url(sealed);
  if (bytes.length <= 28) throw new Error(); // An AES-GCM nonce and tag surround the item.
  const cipher = { name: 'AES-GCM', iv: bytes.subarray(0, 12), ...(bound && { additionalData: bound }) };
  const plain = await crypto.subtle.decrypt(cipher, key, bytes.subarray(12));
  const item = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  if (!item || !['message', 'task', 'epic'].includes(item.kind) || typeof item.title !== 'string' ||
      typeof item.text !== 'string') throw new Error();
  return item;
}

/**
 * A member's full copy of a link that hides sensitive data, or null, and then the page shows the
 * hidden one. Its key needs the link's key and a half the relay gives only to members; it opens
 * only for this link, beside the hidden copy `hidden` it was sealed with.
 */
async function readFull(token, hidden) {
  try {
    const response = await fetch(main.dataset.item + '/full', {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { authorization: 'Bearer ' + token },
    });
    if (!response.ok) return null;
    const { sealed, half } = await response.json();
    const halfBytes = decodeBase64Url(half);
    if (!linkBytes || halfBytes.length !== 32) return null;
    const words = new TextEncoder();
    const both = new Uint8Array(64);
    both.set(linkBytes);
    both.set(halfBytes, 32);
    const base = await crypto.subtle.importKey('raw', both, 'HKDF', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: words.encode('yoke item full copy v1') },
      base, { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
    );
    const id = words.encode(main.dataset.item.split('/').pop());
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', words.encode(hidden)));
    const bound = new Uint8Array(id.length + digest.length);
    bound.set(id);
    bound.set(digest, id.length);
    return await openItem(key, sealed, bound);
  } catch {
    return null;
  }
}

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
  let item = await openItem(key, sealed);
  if (member === true && token && item.level === 'full') {
    // The full copy is the item as members see it, so its own level, with nothing hidden, draws it.
    const full = await readFull(token, sealed);
    if (full?.kind === item.kind) item = full;
  }

  blurred = item.level === 'floor' || item.level === 'full';
  hiddenIds = item.level === 'full';
  ownId = item.id;
  title.replaceChildren(...shown(item.title || 'Shared ' + item.kind));
  showItem(item);
  status.textContent = '';
  actions.replaceChildren();
  session = member === true ? token ?? null : null;
  // As the host's Yoke puts it (`reply_context` in item_shares.rs).
  replyContext = AUDIT[item.id] ?? 'Reply on the shared ' + item.kind + (itemTarget(item) ? ' ' + item.id : '');
  offerReply(key, !!token, member === true && !!session);
  // The sign-in tab says where a reader who isn't a member stands, so it waits for this read.
  if (member !== true && token) asker.reading = offerRequest(token, false);
  // A member has nothing to ask for, so a request that waited on a sign-in ends here.
  if (member === true) asker.retry = false;
  const target = itemTarget(item);
  // Nothing opens the audit log in Yoke, but a member can still reply about it.
  if (!target && !AUDIT[item.id]) return;
  // Yoke for Mac is signed in with its own account and opens the item only in a project it has, so
  // whoever is signed in on this page, or no one, it goes straight there.
  if (target) offerApp(target);
  // Only the reply that asked for the sign-in, unchanged since, posts without another press.
  const draft = document.querySelector('.reply textarea')?.value.trim();
  if (postAfterSignIn && session && posting && draft === posting.text) void post(key);
  postAfterSignIn = false;
  if (!target || !main.dataset.webApp) return;
  if (member === true) linkTo(main.dataset.webApp + '/#' + target, 'Open in browser');
  else if (!token) offerSignIn(key, false);
  else if (!standingNote()) status.textContent = 'This account isn\'t a member of this project. Ask a project member to add you.';
}


const SVG = 'http://www.w3.org/2000/svg';
const COLUMNS = [['backlog', 'Backlog'], ['blocked', 'Blocked'], ['in_progress', 'In progress'], ['done', 'Done']];
const RISK_NAMES = { low: 'Low', medium: 'Medium', high: 'High', 'very-high': 'Very high' };
const COLUMN_NAMES = Object.fromEntries(COLUMNS);
/** The app's status colours (STATUS_COLOR, NEEDS_YOU_COLOR in src/boardLogic.ts). */
const COLOR = { backlog: '#807e77', blocked: '#b05e00', in_progress: '#2a8f52', done: 'var(--done)' };
const NEEDS_YOU = '#a61b1b';
/** The app's priority chiclets (PRIORITIES in src/boardLogic.ts); P4 is outlined. */
const PRIORITY = [['Urgent', '#a61b1b'], ['High', '#7c3aed'], ['Medium', '#2563eb'], ['Low', '#6f6d66'], ['Someday', null]];
// Lucide's layers and message-square icons (ISC, LICENSES/ISC-lucide.txt).
const LAYERS = ['M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z',
  'M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12', 'M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17'];
const MESSAGE = ['M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z'];

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter(child => child !== null && child !== undefined));
  return node;
}

function icon(paths) {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [name, value] of [['viewBox', '0 0 24 24'], ['width', '12'], ['height', '12'], ['fill', 'none'],
    ['stroke', 'currentColor'], ['stroke-width', '2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']]) {
    svg.setAttribute(name, value);
  }
  for (const d of paths) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const columnOf = status => (COLUMN_NAMES[status] ? status : null);
const sizeOf = size => (typeof size === 'string' && /^[A-Za-z]{1,3}$/.test(size) ? size.toUpperCase() : null);
const priorityOf = priority => (Number.isInteger(priority) && priority >= 0 && priority < PRIORITY.length ? priority : null);

/** Kind and status of a task or epic pill, from what the snapshot says of it. */
function pillOf(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(raw.id) || raw.id.length > 128) return null;
  return { id: raw.id, epic: raw.epic === true, status: columnOf(raw.status), needsYou: raw.needs_you === true,
    priority: priorityOf(raw.priority), size: sizeOf(raw.size) };
}

/** `task-7k2.5` for `yoke-7k2.5`, as the app labels it (beadLabel in src/boardLogic.ts). */
const labelOf = ({ id, epic }) => (epic ? 'epic-' : 'task-') + (isHidden(id) ? '•••' : id.slice(id.lastIndexOf('-') + 1));
const wordsOf = ({ status, needsYou, epic }) => {
  const words = status ? COLUMN_NAMES[status] + (needsYou && status !== 'done' ? ', needs you' : '') : 'Status unknown';
  return epic ? 'Epic, ' + words.toLowerCase() : words;
};
const colorOf = ({ status, needsYou }) => (needsYou && status !== 'done' ? NEEDS_YOU : COLOR[status] ?? COLOR.backlog);

function chiclet(priority) {
  const chip = el('span', 'prio', 'P' + priority);
  const color = PRIORITY[priority][1];
  if (color) chip.style.setProperty('--pc', color);
  else chip.classList.add('outline');
  return chip;
}

/** Where a pill opens: the item in Yoke for Mac, in its project, for an account that has it. */
function appHref(kind, id) {
  return 'yoke://shared-item?' + new URLSearchParams({ room: main.dataset.room, kind, id });
}

/** A task or epic pill as the app draws it: its status mark, its id by kind, priority and size. */
function beadPill(pill, text) {
  const mark = pill.epic ? icon(LAYERS) : el('i', 'dot');
  mark.classList.add('mark');
  const link = el('a', 'pill bead-pill', mark, el('span', 'pill-id', text ?? labelOf(pill)));
  link.style.setProperty('--dot', colorOf(pill));
  if (pill.priority !== null || pill.size) {
    link.append(el('span', 'badges', pill.priority === null ? null : chiclet(pill.priority), pill.size ? el('span', 'size', pill.size) : null));
  }
  const hidden = isHidden(pill.id);
  if (!hidden) link.href = appHref(pill.epic ? 'epic' : 'task', pill.id);
  const details = [wordsOf(pill), pill.priority === null ? null : `P${pill.priority} ${PRIORITY[pill.priority][0]}`, pill.size ? 'Size ' + pill.size : null];
  link.title = [hidden ? labelOf(pill) : pill.id, ...details.filter(Boolean), hidden ? null : 'open in Yoke for Mac'].filter(Boolean).join(' · ');
  link.setAttribute('aria-label', [labelOf(pill), ...details.filter(Boolean), hidden ? null : 'Open in Yoke for Mac'].filter(Boolean).join(' · '));
  return link;
}

function messagePill(id) {
  const link = el('a', 'pill msg-pill', icon(MESSAGE), 'msg-' + id.slice(-7));
  link.href = appHref('message', id);
  link.title = `Show Yoke message ${id} in chat, in Yoke for Mac`;
  return link;
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The @-mentions the snapshot names, and the pattern that finds them as the app reads a mention:
 *  not inside a word, a path or an address, and not going on into more. Null when it names none. */
function mentionsIn(mentions) {
  const known = new Map();
  for (const m of Array.isArray(mentions) ? mentions.slice(0, 200) : []) {
    if (!m || typeof m.name !== 'string' || !/^[\p{L}\p{M}\p{N}_-]{1,64}$/u.test(m.name)) continue;
    known.set(m.name.toLowerCase(), m);
  }
  if (!known.size) return null;
  // Names hold only letters, digits, _ and -, which mean themselves in a pattern.
  const names = [...known.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_@/.-])@(${names.join('|')})(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}_])`, 'giu');
  return { known, pattern };
}

/** The words of `text` from `from` to `to`, with each @-mention in them drawn as the app draws it: an
 *  agent with the mark of what runs it, a person with their photo (or initials). The pattern reads the
 *  whole text, so a mention right after a task pill is judged by what is written there. */
function withMentions(text, from, to, mentions) {
  if (!mentions) return [text.slice(from, to)];
  const { known, pattern } = mentions;
  const parts = [];
  let at = from;
  pattern.lastIndex = from;
  for (let match; (match = pattern.exec(text)) && match.index + match[0].length <= to;) {
    // The pattern matches by case folding, which can pair letters lowercasing doesn't ("ſ" and "s").
    const m = known.get(match[1].toLowerCase()) ??
      [...known.values()].find(k => new RegExp(`^(?:${k.name})$`, 'iu').test(match[1]));
    if (!m) continue;
    parts.push(text.slice(at, match.index), mentionPill(match[0], m));
    at = match.index + match[0].length;
  }
  parts.push(text.slice(at, to));
  return parts;
}

function mentionPill(written, m) {
  const span = document.createElement('span');
  if (typeof m.agent === 'string') {
    span.className = 'mention agent-pill';
    const marks = document.querySelector('#kinds')?.content.querySelectorAll('[data-kind]') ?? [];
    const mark = m.agent && [...marks].find(k => k.dataset.kind === m.agent);
    span.title = mark ? 'Agent on ' + mark.dataset.label : 'Agent';
    if (mark) span.append(mark.cloneNode(true));
  } else {
    span.className = 'mention person-mention';
    span.title = m.name;
    const face = document.createElement('span');
    face.className = 'member-avatar';
    face.setAttribute('aria-hidden', 'true');
    if (typeof m.photo === 'string' && m.photo.startsWith('https://img.clerk.com/')) {
      const img = document.createElement('img');
      img.src = m.photo;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      // A photo that doesn't load leaves their initials.
      img.addEventListener('error', () => { face.textContent = initials(m.name); });
      face.append(img);
    } else {
      face.textContent = initials(m.name);
    }
    span.append(face);
  }
  span.append(written);
  return span;
}

function initials(name) {
  return name.split(/[-_]+/).filter(Boolean).slice(0, 2).map(word => [...word][0].toUpperCase()).join('');
}

/** The item's words with its task, epic and message references as pills, as the app shows them,
 *  and its @-mentions as the app draws them. */
function withPills(text, refs, mentions = null) {
  const spelled = new Map();
  // A hidden ref's label is the same for every one of them, so only its alias finds it.
  for (const ref of refs) for (const spelling of isHidden(ref.id) ? [ref.id] : [ref.id, labelOf(ref)]) if (!spelled.has(spelling)) spelled.set(spelling, ref);
  const beads = [...spelled.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  // As MESSAGE_ID in src/messageIdLogic.ts.
  const message = '(?:Yoke msg |msg-)(s-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?:s-)?[0-7][0-9A-HJKMNP-TV-Z]{25})';
  const pattern = new RegExp(`(?<![\\w./:-])(?:${message}${beads.length ? '|(' + beads.join('|') + ')' : ''})(?![\\w-]|\\.[A-Za-z0-9])`, 'g');
  const parts = [];
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(...withMentions(text, at, match.index, mentions));
    parts.push(match[1] ? messagePill(match[1]) : beadPill(spelled.get(match[2])));
    at = match.index + match[0].length;
  }
  parts.push(...withMentions(text, at, text.length, mentions));
  return parts.filter(part => part !== '').flatMap(part => (typeof part === 'string' ? shown(part) : [part]));
}

/** ARCI letters as the app's chat draws them (ARCI and TOKEN in src/arciLogic.ts): [A], [R], [C] or
 *  [I] on its own right before an @mention is a coloured square; anywhere else it stays text. */
const ARCI = { A: 'Accountable', R: 'Responsible', C: 'Consulted', I: 'Informed' };
const ARCI_TOKEN = /(?<=^|[\s(])\[([ARCI])\](?=\s*@[\p{L}\p{N}_])/gu;

function arciPill(letter) {
  const square = el('span', 'arci arci-' + letter.toLowerCase(), letter);
  square.title = ARCI[letter];
  square.setAttribute('role', 'img');
  square.setAttribute('aria-label', ARCI[letter] + ':');
  return square;
}

/** A run of plain words: its ARCI letters, references and @-mentions drawn as the app draws them. */
function decorated(text, refs, mentions) {
  const parts = [];
  let at = 0;
  for (const match of text.matchAll(ARCI_TOKEN)) {
    parts.push(...withPills(text.slice(at, match.index), refs, mentions), arciPill(match[1]));
    at = match.index + match[0].length;
  }
  parts.push(...withPills(text.slice(at), refs, mentions));
  return parts;
}

/** `code`, **bold**, *italic* or _italic_, [a link](https://…) and a bare https address, as the
 *  app's Markdown shows them. Code stays as written; bold and italic words keep their pills. */
const INLINE = new RegExp([
  '`([^`\\n]+)`',
  '\\*\\*(?=\\S)([^\\n]+?)(?<=\\S)\\*\\*',
  '\\[([^\\]\\n]+)\\]\\((https://[^\\s()]+)\\)',
  '(?<![\\p{L}\\p{N}_./@-])(https://[^\\s<>"`\\uE000\\uE001]+)',
  '(?<![\\p{L}\\p{N}*])\\*(?=[^\\s*])([^*\\n]+?)(?<=[^\\s*])\\*(?![\\p{L}\\p{N}*])',
  '(?<![\\p{L}\\p{N}_])_(?=[^\\s_])([^_\\n]+?)(?<=[^\\s_])_(?![\\p{L}\\p{N}_])',
].join('|'), 'gu');

/** A bare address without the sentence punctuation after it, or a closing bracket it doesn't
 *  open, as the app trims it (trimUrl in src/markdown.ts). */
function trimmedUrl(url) {
  const n = { '(': 0, ')': 0, '[': 0, ']': 0 };
  for (const c of url) if (c in n) n[c]++;
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    const unbalanced = (last === ')' && n['('] < n[')']) || (last === ']' && n['['] < n[']']);
    if (!(/[.,;:!?'*_~]/.test(last) || unbalanced)) return url.slice(0, end);
    if (last in n) n[last]--;
    end--;
  }
}

/** The address a link may open: https, with a host, no longer than the app opens (safeHref and
 *  MAX_URL in src/markdown.ts). */
function openable(url) {
  if (url.length > 4096 || !/^https:\/\/[^/?#]/.test(url)) return false;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/** A link that opens in a new tab, its words shown as written. */
function mdLink(href, label) {
  const link = el('a', 'md-link', ...shown(label));
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function inline(text, refs, mentions) {
  const parts = [];
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    parts.push(...decorated(text.slice(at, match.index), refs, mentions));
    const [, code, bold, label, href, bare, star, under] = match;
    if (bare !== undefined) {
      const url = trimmedUrl(bare);
      if (openable(url)) {
        parts.push(mdLink(url, url));
        // Punctuation trimmed off goes on as words.
        at = match.index + url.length;
      } else {
        parts.push(...decorated(bare, refs, mentions));
        at = match.index + bare.length;
      }
      continue;
    }
    if (code !== undefined) parts.push(el('code', null, ...shown(code)));
    else if (bold !== undefined) parts.push(el('strong', null, ...inline(bold, refs, mentions)));
    else if (label !== undefined) parts.push(mdLink(href, label));
    else parts.push(el('em', null, ...inline(star ?? under, refs, mentions)));
    at = match.index + match[0].length;
  }
  parts.push(...decorated(text.slice(at), refs, mentions));
  return parts;
}

/** A table row's cells, split on pipes that aren't escaped, as the app splits them (tableCells in
 *  src/markdown.ts). */
function tableCells(line) {
  const source = line.trim();
  const cells = [];
  let cell = '';
  let endedOnPipe = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    endedOnPipe = false;
    if (c === '\\' && source[i + 1] === '|') { cell += '|'; i++; }
    else if (c === '\\' && source[i + 1] === '\\') { cell += '\\\\'; i++; }
    else if (c === '|') { cells.push(cell.trim()); cell = ''; endedOnPipe = true; }
    else cell += c;
  }
  cells.push(cell.trim());
  if (source.startsWith('|')) cells.shift();
  if (endedOnPipe) cells.pop();
  return cells;
}

const LIST_ENTRY = /^\s*(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
/** A quote line, as the app reads one: up to three spaces, `>`, then a space or the line's end. */
const QUOTE = /^ {0,3}>(?: |$)/;
/** Quotes in quotes past this depth stay as their `>` text, as in the app. */
const QUOTE_DEPTH = 8;

/** The item's words as the app shows a message: paragraphs, headings, lists, quotes, rules, tables and
 *  code blocks, with inline Markdown and pills inside them. Nothing in the words becomes HTML. */
function formatted(text, refs, mentions, depth = 0) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let paragraph = null;
  let list = null;
  const words = line => inline(line, refs, mentions);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const code = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) code.push(lines[i]);
      blocks.push(el('pre', null, el('code', null, ...shown(code.join('\n')))));
      paragraph = list = null;
      continue;
    }
    // Consecutive `>` lines are one quote, read again as blocks of their own; the line after them is
    // the writer's own.
    if (depth < QUOTE_DEPTH && QUOTE.test(line)) {
      const inner = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) inner.push(lines[i].replace(QUOTE, ''));
      i--;
      blocks.push(el('blockquote', 'md-quote', ...formatted(inner.join('\n'), refs, mentions, depth + 1)));
      paragraph = list = null;
      continue;
    }
    if (!line.trim()) {
      paragraph = list = null;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push(el('hr'));
      paragraph = list = null;
      continue;
    }
    const header = tableCells(line);
    const separator = tableCells(lines[i + 1] ?? '');
    if (line.includes('|') && !LIST_ENTRY.test(line) && separator.length && header.length === separator.length && separator.every(c => /^:?-{3,}:?$/.test(c))) {
      const align = separator.map(c => (c.startsWith(':') ? (c.endsWith(':') ? 'center' : 'left') : c.endsWith(':') ? 'right' : null));
      const cell = (tag, words_, n) => el(tag, align[n] ? 'md-align-' + align[n] : null, ...words(words_));
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trim() && !/^\s*(`{3,}|~{3,})/.test(lines[i]) && !/^\s{0,3}#{1,6}\s/.test(lines[i]) && !LIST_ENTRY.test(lines[i]); i++) {
        const cells = tableCells(lines[i]);
        rows.push(el('tr', null, ...header.map((_, n) => cell('td', cells[n] ?? '', n))));
      }
      i--;
      const head = el('tr', null, ...header.map((c, n) => cell('th', c, n)));
      for (const th of head.children) th.scope = 'col';
      const table = el('div', 'markdown-table', el('table', null, el('thead', null, head), el('tbody', null, ...rows)));
      table.tabIndex = 0;
      table.setAttribute('role', 'region');
      table.setAttribute('aria-label', 'Table');
      blocks.push(table);
      paragraph = list = null;
      continue;
    }
    // Read from the trimmed line, with closing #s taken off by hand: a pattern that also skips
    // trailing spaces backtracks over a long run of them for seconds.
    const heading = /^(#{1,6})\s+(.*)$/.exec(line.trim());
    if (heading) {
      let label = heading[2];
      let end = label.length;
      while (end > 0 && label[end - 1] === '#') end--;
      if (end < label.length && (end === 0 || /\s/.test(label[end - 1]))) label = label.slice(0, end).trimEnd();
      // The page's own h1 and h2 are the title and its sections, so the words' headings sit below them.
      blocks.push(el('h' + Math.min(heading[1].length + 2, 6), 'md-heading', ...words(label)));
      paragraph = list = null;
      continue;
    }
    const entry = LIST_ENTRY.exec(line);
    if (entry) {
      const ordered = entry[2] !== undefined;
      if (!list || list.ordered !== ordered) {
        list = { ordered, node: el(ordered ? 'ol' : 'ul', 'md-list') };
        if (ordered && entry[2] !== '1') list.node.start = Number(entry[2]);
        blocks.push(list.node);
      }
      paragraph = null;
      list.node.append(el('li', null, ...words(entry[3])));
      continue;
    }
    // An indented line goes on with the list entry above it.
    if (list && /^\s/.test(line)) {
      list.node.lastElementChild.append(el('br'), ...words(line.trim()));
      continue;
    }
    list = null;
    if (paragraph) paragraph.append(el('br'), ...words(line));
    else blocks.push(paragraph = el('p', null, ...words(line)));
  }
  return blocks;
}

/** The last part of the item itself: an epic's tasks, or its words. Replies go below it. */
const itemEnd = () => main.querySelector('.lanes') ?? content;

function clearPanel() {
  for (const old of main.querySelectorAll('.item-pill, .details, .section-title, .lanes')) old.remove();
  showProject('');
}

/** The item as its panel in the app: its pill, its details, its words and an epic's tasks. */
function showItem(item) {
  clearPanel();
  showProject(item.project);
  const refs = Array.isArray(item.refs) ? item.refs.map(pillOf).filter(Boolean).slice(0, 200) : [];
  const byId = new Map(refs.map(ref => [ref.id, ref]));
  const column = item.kind === 'message' ? null : columnOf(item.status);
  content.replaceChildren(...formatted(item.text, refs, mentionsIn(item.mentions)));
  content.hidden = !item.text;
  if (!column) return;
  const self = { id: item.id, epic: item.kind === 'epic', status: column, needsYou: item.needs_you === true,
    priority: priorityOf(item.priority), size: sizeOf(item.size) };
  const pill = beadPill(self);
  pill.classList.add('item-pill');
  title.before(pill);
  const rows = el('dl', 'details');
  const row = (name, ...value) => rows.append(el('div', null, el('dt', null, name), el('dd', null, ...value)));
  const words = el('span', 'status', COLUMN_NAMES[column]);
  words.style.setProperty('--dot', colorOf(self));
  row('Status', words);
  row('Priority', self.priority === null ? el('span', 'prio outline', 'P–') : chiclet(self.priority));
  if (typeof item.risk === 'string' && item.risk) {
    // The level's name in the purple pill the app draws: "Very high", not the label's "very-high".
    const name = RISK_NAMES[item.risk] || item.risk[0].toUpperCase() + item.risk.slice(1, 40);
    const risk = el('span', 'risk', ...shown(name));
    if (!name.includes('\uE000')) risk.title = `${name} risk`;
    row('Risk', risk);
  }
  if (self.size) row('Size', el('span', 'size', self.size));
  const parent = byId.get(item.parent);
  if (parent) row('Epic', beadPill(parent));
  const labels = Array.isArray(item.labels) ? item.labels.filter(label => typeof label === 'string' && label).slice(0, 30) : [];
  if (labels.length) row('Labels', ...labels.map(label => el('span', 'label', ...shown(label.slice(0, 60)))));
  content.before(el('h2', 'section-title', 'Details'), rows);
  if (item.text) content.before(el('h2', 'section-title', 'Description'));
  const children = Array.isArray(item.children) ? item.children.map(id => byId.get(id)).filter(Boolean) : [];
  const counts = item.task_counts && typeof item.task_counts === 'object' ? item.task_counts : {};
  const lanes = el('div', 'lanes');
  for (const [key, name] of COLUMNS) {
    const here = children.filter(child => (child.status ?? 'backlog') === key);
    // Every task counts, also the ones a long epic's snapshot leaves out.
    const count = Math.max(here.length, Number.isSafeInteger(counts[key]) ? Math.min(counts[key], 100000) : 0);
    if (!count) continue;
    const more = count - here.length;
    lanes.append(el('section', null, el('h3', null, name + ' ', el('span', 'count', String(count))), ...here.map(child => beadPill(child)),
      more ? el('p', 'more', `${more} more in Yoke`) : null));
  }
  if (!lanes.children.length) return;
  lanes.setAttribute('aria-label', 'Tasks');
  content.after(lanes);
}

function showProject(project) {
  projectName = typeof project === 'string' ? project.trim().slice(0, 80) : '';
  banner.querySelector('.project').replaceChildren(...shown(projectName));
}

/** The account whose name the banner shows. */
let named;

/** Who this tab is signed in as, by the name the sign-in tab read from their account. With no name,
 *  the same account keeps the one shown and any other hides it. */
function showAccount(name) {
  const shown = typeof name === 'string' ? name.trim().slice(0, 80) : '';
  const account = banner.querySelector('.account');
  const signedIn = claims(asker.token)?.sub;
  if (!shown) {
    if (signedIn !== named) account.hidden = true;
    return;
  }
  named = signedIn;
  account.replaceChildren(el('span', 'avatar', [...shown][0].toUpperCase()), el('span', null, shown));
  account.title = 'Signed in as ' + shown;
  account.hidden = false;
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
  const read = await readStanding(token);
  if (asker.token !== token) return;
  if (read) asker.standing = read.standing;
  if (standingNote()) status.textContent = standingNote();
  if (asker.retry && !standingNote()) {
    asker.retry = false;
    status.textContent = await requestToJoin({ pressed: false });
  }
  if (button && !standingNote()) {
    const ask = document.createElement('button');
    ask.type = 'button';
    ask.className = 'primary';
    ask.dataset.ask = '';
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

/** `token`, or a fresh one of the same account from the sign-in tab when it is about to run out:
 *  another account signed in since in that tab isn't taken for the one signed in here. */
async function renewed(token) {
  if (lastsAnother(token, 30)) return token;
  const fresh = await freshSession();
  const account = claims(token)?.sub;
  return fresh && typeof account === 'string' && claims(fresh)?.sub === account ? fresh : token;
}

/** The request waits on a fresh sign-in: one link to it, where the reader can reach it: in the
 *  prompt while it is open, which makes the page behind it inert. */
function signInAgain() {
  asker.retry = true;
  for (const old of document.querySelectorAll('a[data-again]')) old.remove();
  const again = linkTo(signInHref(currentKey), 'Log in again');
  again.dataset.signIn = '';
  again.dataset.again = '';
  if (join.open) join.querySelector('.choices')?.prepend(again);
}

/** Ask the owners to let this reader in. Returns what to tell them. An expired session sends them
 *  to sign in again, and the request goes once it comes back, unless they closed the prompt meanwhile.
 *  An account with no name is asked for one first, unless one was `named` just now. A request no one
 *  `pressed` for only says so: opened by itself, the question would take what they are typing. */
async function requestToJoin({ named = false, pressed = true } = {}) {
  const { dismissals, token } = asker;
  let response;
  try {
    response = await fetch(joinPath(), {
      method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ asks_name: true }),
    });
  } catch {
    return asker.token === token ? 'Couldn\'t send the request. Check your connection and try again.' : status.textContent;
  }
  const { error } = response.ok ? {} : await response.json().catch(() => ({}));
  // Signed in again meanwhile: what that sign-in put on the page stands.
  if (asker.token !== token) return status.textContent;
  if (response.ok) {
    asker.standing = 'requested';
    return REQUESTED;
  }
  if (response.status === 401) {
    if (asker.dismissals !== dismissals) return 'Your sign-in here expired, so the request wasn\'t sent.';
    signInAgain();
    return 'Your sign-in here expired. Log in again in the new tab, and the request goes then.';
  }
  if (error === 'name_needed') {
    if (named) return BAD_NAME;
    if (!pressed) return NO_NAME;
    if (asker.dismissals === dismissals) askForName();
    return NAME_FIRST;
  }
  // Listed already: whether admitted or still waiting for the owner, the relay says on a read.
  if (error === 'already_member') {
    const read = await readStanding(token);
    if (asker.token !== token) return status.textContent;
    if (read) asker.standing = read.standing;
    return standingNote() || 'This account is already listed in the project. Open this item in Yoke.';
  }
  if (error === 'is_host') return 'This is your project. Open this item in Yoke.';
  if (error === 'requests_full') return 'This project has too many requests waiting. Ask the person who sent you this link to add you.';
  if (error === 'rate_limited') return 'Too many requests to join from this network. Try again later.';
  if (response.status === 404) return unavailable;
  return 'Couldn\'t send the request. Try again.';
}

/** Ask a reader whose account has no name for one, in the join prompt, save it to their account and
 *  send the request: without it the owner couldn't tell who is asking. Closing the prompt sends nothing. */
function askForName() {
  const { dismissals } = asker;
  const heading = el('h2', null, 'Add your name to ask to join');
  heading.id = 'join-title';
  const input = document.createElement('input');
  Object.assign(input, { name: 'name', autocomplete: 'name', maxLength: 40, value: asker.typed });
  const said = el('p', 'name-error');
  said.id = 'name-error';
  said.setAttribute('role', 'alert');
  input.setAttribute('aria-describedby', said.id);
  const save = el('button', 'primary', 'Save and request');
  const choices = el('div', 'choices', save);
  const form = el('form', null,
    el('p', null, 'The owner and Admins see it with your request, and so does everyone in the projects you are in, now or later. It is saved to your Yoke account.'),
    el('label', 'name-field', 'Name', input), said, choices);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    asker.typed = input.value.trim();
    said.textContent = asker.typed ? '' : 'Enter a name.';
    input.removeAttribute('aria-invalid');
    // Before the button is disabled, which would drop the keyboard out of the prompt.
    input.focus();
    if (!asker.typed) return;
    save.disabled = input.readOnly = true;
    save.textContent = 'Saving…';
    let answer = await saveName(asker.typed, dismissals);
    // null: saved, and the prompt is still open for the same account.
    if (answer === null) answer = await requestToJoin({ named: true });
    save.disabled = input.readOnly = false;
    save.textContent = 'Save and request';
    if (standingNote()) {
      status.textContent = standingNote();
      actions.querySelector('button[data-ask]')?.remove();
      if (form.isConnected && join.open) {
        askToJoin(currentKey, true);
        // The keyboard moves to the X, which reads out what came of it.
        const close = join.querySelector('.close');
        close.setAttribute('aria-describedby', 'join-why');
        close.focus();
      }
    // Closed meanwhile: there is no box left to type another name in.
    } else if (asker.dismissals !== dismissals) status.textContent = answer === BAD_NAME ? NO_NAME : answer;
    else {
      said.textContent = answer;
      if (answer === BAD_NAME) input.setAttribute('aria-invalid', 'true');
    }
  });
  join.replaceChildren(heading, form, closeButton());
  if (!join.open) join.showModal();
  input.focus();
  status.textContent = NAME_FIRST;
}

/** Saves `name` to the reader's account. Null once saved with the request still wanted, or what to tell them. */
async function saveName(name, dismissals) {
  const from = asker.token;
  const token = await renewed(from);
  // As in requestToJoin: a newer sign-in stands, and sends the request itself.
  if (asker.token !== from) return status.textContent;
  if (asker.dismissals !== dismissals) return NAME_FIRST;
  asker.token = token;
  let response;
  try {
    response = await fetch('/api/account', {
      method: 'PATCH', cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  } catch {
    return asker.token === token ? 'Couldn\'t save your name. Check your connection and try again.' : status.textContent;
  }
  const kept = await response.json().catch(() => ({}));
  if (asker.token !== token) return status.textContent;
  if (response.ok) {
    showAccount(kept?.name);
    return asker.dismissals === dismissals ? null : 'Your name is saved, but the request wasn\'t sent.';
  }
  if (response.status === 401 && asker.dismissals === dismissals) {
    signInAgain();
    return 'Your sign-in here expired, so your name wasn\'t saved. Log in again in the new tab.';
  }
  if (response.status === 400 || response.status === 422) return BAD_NAME;
  if (response.status === 429) return 'Too many tries just now. Wait a minute, then try again.';
  return 'Couldn\'t save your name. Try again.';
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
/** The signed-in member's session, which posts their replies; none for anyone else. */
let session = null;
/** Set when a reply's post needed a fresh sign-in: the session it brings posts it. */
let postAfterSignIn = false;
/** The reply being posted and its id, kept while it is retried so the host takes it once. */
let posting = null;
/** What a reply is about, ahead of its words in a chat on the server. */
let replyContext = '';
const REPLY_MAX = 4000;
/** The most reply the relay takes (SHARE_REPLY_MAX in room.ts, 12 KiB of base64), as UTF-8 JSON before
 *  sealing, less the nonce and tag, with room to spare. */
const REPLY_BYTES_MAX = 9000;
const TOO_LONG = 'This reply is too long to send. Shorten it and post again.';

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
      // From here on, what was asked for the sign-in before says nothing here. Another account starts
      // from nothing known. The same one keeps what was known while the relay can't be asked; Request
      // to join stays on offer then, and the relay keeps one request per account.
      if (asker.token !== token) asker.standing = null;
      // A name typed for one account is never offered to another.
      if (claims(asker.token)?.sub !== claims(token)?.sub) asker.typed = '';
      asker.token = token;
      showAccount(event.data.name);
      signIn = null;
      for (const link of document.querySelectorAll('a[data-sign-in]')) link.remove();
      if (join.open) join.close();
      status.textContent = 'Opening shared item…';
      try {
        await readItem(key, token);
        await asker.reading;
      } catch { showUnavailable(); }
      asker.reading = null;
      // The sign-in tab is the one in front: it shows what this tab now offers, or why not.
      const links = [...actions.querySelectorAll('a:not([data-sign-in])')]
        .map(link => ({ label: link.textContent, href: link.getAttribute('href') }));
      channel.postMessage({ done: { links, note: status.textContent, reply: !!session } });
      renewFrom(channel);
    });
    window.addEventListener('pagehide', () => channel.close(), { once: true });
  }
  return '/s/auth/' + signIn.id;
}

function offerSignIn(key, required) {
  const link = linkTo(signInHref(key), required ? 'Sign up or log in' : 'Open in browser');
  link.dataset.signIn = '';
  if (required) status.textContent = 'Only project members can view this item. Sign up or log in in the new tab, then return here.';
  else link.addEventListener('click', () => {
    status.textContent = 'Sign up or log in in the new tab, then return here.';
  });
}

/** A reply box under the item. A signed-in member's Post sends the reply to the project's chat;
 *  anyone else's opens the prompt to join instead of sending anything, and what they typed stays. */
function offerReply(key, signedIn, member) {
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
    const said = document.createElement('p');
    said.className = 'reply-status';
    said.setAttribute('aria-live', 'polite');
    reply.append(box, post, said);
    (document.querySelector('.sent') ?? itemEnd()).after(reply);
  }
  reply.querySelector('button').onclick = member ? () => post(key) : () => askToJoin(key, signedIn);
}

function replyNote(text) {
  const said = document.querySelector('.reply-status');
  if (said) said.textContent = text;
}

const sendReply = body => fetch(main.dataset.item + '/reply', {
  method: 'POST',
  cache: 'no-store',
  credentials: 'omit',
  redirect: 'error',
  referrerPolicy: 'no-referrer',
  headers: { authorization: 'Bearer ' + session, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const refusal = response => response.ok ? undefined : response.json().then(body => body?.error, () => undefined);

/** The reply is in the chat, or on its way: the box is free for another. */
function took(text) {
  posting = null;
  const box = document.querySelector('.reply textarea');
  if (box?.value.trim() === text) box.value = '';
  showSent(text);
}

/** Seals the member's reply with this link's key, which only the host's Yoke also holds, and sends
 *  it. The relay checks who is signed in and passes it on; the host's Yoke opens it and posts it in
 *  the project's chat as theirs. When the project's chat is on the server instead, the relay says so,
 *  and the reply goes again in words, for it to post there. */
async function post(key) {
  const reply = document.querySelector('.reply');
  const box = reply?.querySelector('textarea');
  const button = reply?.querySelector('button');
  if (!box || !button || button.disabled) return;
  const text = box.value.trim();
  if (!text) return box.focus();
  const plain = new TextEncoder().encode(JSON.stringify({ text }));
  if (text.length > REPLY_MAX || plain.length > REPLY_BYTES_MAX) return replyNote(TOO_LONG);
  if (posting?.text !== text) posting = { text, id: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))) };
  const { id } = posting;
  button.disabled = true;
  replyNote('Sending…');
  try {
    // Only the account that signed in here posts. A sign-in that finished during the wait stands.
    const from = session;
    const token = await renewed(from);
    if (session === from) session = token;
    // That sign-in was someone who isn't a member: Post now asks them to join.
    if (!session) return replyNote('');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
    let response = await sendReply({ id, sealed: encodeBase64Url(new Uint8Array([...iv, ...cipher])) });
    let error = await refusal(response);
    if (error === 'tasks_on_server' && session) {
      response = await sendReply({ id, text: replyContext + '\n\n' + text });
      error = await refusal(response);
    }
    if (response.status === 201) {
      took(text);
      replyNote('Posted in the project\'s chat.');
      return;
    }
    // The id is this draft's alone, so another account signed in here before posted these words.
    if (error === 'id_used') {
      took(text);
      return replyNote('Already in the project\'s chat, from the account you used here before.');
    }
    if (response.status === 202) {
      took(text);
      replyNote('Sent to the project. The owner\'s Yoke posts it in the chat when it\'s online.');
      return;
    }
    // Someone who can't post signed in while it was on its way: what that put on the page stands.
    if (!session) return replyNote('');
    if (response.status === 401) {
      // The page's sign-in lasts only so long: a new one posts this reply.
      postAfterSignIn = true;
      if (!actions.querySelector('a[data-sign-in]')) {
        const again = linkTo(signInHref(key), 'Sign up or log in to post');
        again.dataset.signIn = '';
      }
      return replyNote('Log in again in the new tab to post your reply. It stays here until then.');
    }
    if (response.status === 404) return showUnavailable();
    if (error === 'no_host_app') return retireReply('Your draft is kept here to copy. To post it, open this item in Yoke.');
    if (error === 'bad_reply') return replyNote(TOO_LONG);
    if (error === 'viewer') return retireReply('Viewers can\'t post in this project. Your draft is kept here to copy.');
    if (error === 'not_member') return retireReply('This account isn\'t a member of the project now. Your draft is kept here to copy.');
    replyNote('Your reply didn\'t send. Try again.');
  } catch {
    replyNote('Your reply didn\'t send. Try again.');
  } finally {
    button.disabled = false;
  }
}

/** Shows a reply this page sent, above the box, as a chat would. */
function showSent(text) {
  let list = document.querySelector('.sent');
  if (!list) {
    list = document.createElement('ol');
    list.className = 'sent';
    list.setAttribute('aria-label', 'Your replies');
    itemEnd().after(list);
  }
  const line = document.createElement('li');
  line.textContent = text;
  list.append(line);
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
  heading.append('Join ', el('bdi', null, ...shown(projectName || 'this project')), ' to comment');
  const why = document.createElement('p');
  why.id = 'join-why';
  const choices = document.createElement('div');
  choices.className = 'choices';
  if (signedIn && standingNote()) {
    why.textContent = asker.standing === 'member' ? MEMBER : standingNote() + ' Once you\'re in, open this item in Yoke to reply.';
  } else if (signedIn) {
    why.textContent = 'This account isn\'t a member of the project. Request to join and the owner and Admins will see it in Yoke, or ask the person who sent you this link to add you.';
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
  // The X is last, so the prompt opens with its first action focused.
  join.replaceChildren(heading, ...(signedIn ? [why] : []), choices, closeButton());
  if (!join.open) join.showModal();
}

function closeButton() {
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'close';
  close.setAttribute('aria-label', 'Close');
  close.append(icon(['M18 6 6 18', 'M6 6l12 12']));
  close.addEventListener('click', () => {
    dismissJoin();
    join.close();
  });
  return close;
}

/** The reader turned the prompt down (its X, or Esc): a request waiting on a fresh sign-in goes
 *  with it. Sign-in closes the prompt too, but that keeps the request. */
function dismissJoin() {
  asker.retry = false;
  asker.dismissals += 1;
  for (const again of document.querySelectorAll('a[data-again]')) again.remove();
}
join.addEventListener('cancel', dismissJoin);

async function openSharedItem() {
  const encoded = /^#k=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
  // The key stays in this tab, which never loads Clerk or sends the fragment.
  try {
    const bytes = decodeBase64Url(encoded);
    if (bytes.length !== 32) throw new Error();
    linkBytes = bytes;
    // Decrypts the item, and encrypts a member's reply for the host's Yoke.
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['decrypt', 'encrypt']);
    await readItem(key);
  } catch { showUnavailable(); }
}

void openSharedItem();
