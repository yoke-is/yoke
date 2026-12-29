// The live stream's page (/live/<room>/<stream>): opens the stream, says where it stands in a banner,
// and shows the project in the app's own window, read only.
import { GENERAL } from '../channelsLogic';
import { drawBlurs } from './blur';
import { createWebAuth, type WebAuthConfig, type WebAuthEnv } from './auth';
import { keepLiveLink, OVER, StreamApi, StreamProject, takeKeptLiveLink, type LiveLink, type StreamState } from './stream';
import { installBridge } from './tauri';
import { UNNAMED } from './project';

/** A Storage that ends with the page. */
export function memoryStorage(): Storage {
  const kept = new Map<string, string>();
  return {
    get length() { return kept.size; },
    key: (i) => [...kept.keys()][i] ?? null,
    getItem: (k) => kept.get(String(k)) ?? null,
    setItem: (k, v) => void kept.set(String(k), String(v)),
    removeItem: (k) => void kept.delete(String(k)),
    clear: () => kept.clear(),
  };
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]>, ...children: (Node | string)[]) => {
  const made = Object.assign(document.createElement(tag), props);
  made.append(...children);
  return made;
};

/** What the page says when there is no project to show. */
export const SAYS: Partial<Record<StreamState | 'no-link' | 'elsewhere' | 'broken', { title: string; detail?: string; act?: string }>> = {
  opening: { title: 'Opening the live stream…' },
  reconnecting: { title: 'Opening the live stream…' },
  paused: { title: 'This live stream is paused', detail: 'It opens here once it is live again.' },
  full: { title: 'This live stream is full', detail: 'It has as many viewers as it can take. Try again in a while.', act: 'Try again' },
  ended: { title: 'This live stream has ended' },
  'sign-in': { title: 'Sign in to watch this live stream', detail: 'It is for project members.', act: 'Sign in' },
  'members-only': { title: 'This live stream is for project members', detail: 'Your Yoke account is not in this project.' },
  removed: { title: 'This live stream is for project members', detail: 'You are no longer in this project.' },
  'no-link': { title: 'Open the live stream’s link again', detail: 'For privacy, this page does not keep the link when it is reloaded.' },
  broken: { title: 'The live stream couldn’t open', detail: 'Check your connection, then open its link again.' },
  elsewhere: { title: 'This live stream is on another server', detail: 'This page can’t open it. Ask for a new link.' },
};
/** What the banner says over a project that is on screen. */
export const bannerSays = (state: StreamState, name: string): string => ({
  paused: 'Paused', reconnecting: 'Reconnecting…', full: 'This live stream is full. Getting back in…',
} as Partial<Record<StreamState, string>>)[state] ?? `Live: watching ${name}`;

/** How near the top of the thread someone scrolls before older messages are read. */
const NEAR_TOP = 600;

export async function bootLive(link: LiveLink, config: WebAuthConfig & { trustedRelays: string[] }, authEnv: WebAuthEnv, callback: URL | null) {
  // The app's window keeps drafts and choices in these. Here they end with the page; the sign-in
  // keeps its own in the tab, through `authEnv`.
  for (const name of ['localStorage', 'sessionStorage'] as const) Object.defineProperty(window, name, { value: memoryStorage(), configurable: true });
  drawBlurs();
  document.body.classList.add('live-stream');
  const app = document.getElementById('app')!;
  const screen = el('main', { className: 'live-screen' }), banner = el('p', { className: 'live-banner', hidden: true });
  banner.setAttribute('role', 'status');
  app.before(banner, screen);
  app.hidden = true;

  let act = () => {};
  function say(what: keyof typeof SAYS, extra?: string) {
    const { title, detail, act: label } = SAYS[what]!;
    const key = JSON.stringify([what, extra]);
    if (screen.dataset.says === key) return;
    screen.dataset.says = key;
    screen.replaceChildren(el('h1', {}, title), ...[extra, detail].flatMap((t) => (t ? [el('p', {}, t)] : [])),
      ...(label ? [el('button', { className: 'btn primary', type: 'button', onclick: () => act() }, label)] : []));
    screen.setAttribute('role', 'status');
  }
  if (link.relay && !config.trustedRelays.includes(link.relay)) return say('elsewhere');
  const { token } = link;
  if (!token) return say('no-link');

  const auth = createWebAuth(config, authEnv);
  let problem: string | undefined;
  if (callback) {
    say('opening');
    try { await auth.finishSignIn(callback); }
    catch { problem = 'Sign-in didn’t finish. Try again.'; }
  }
  const relay = link.relay ?? config.relay;
  const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();
  const emit = (name: string) => listeners.get(name)?.forEach((fn) => fn({ payload: undefined }));
  let shown = false, broken = false;
  let channel: (room: string) => string = () => GENERAL;
  let readTasks = () => {}, tasksRead = 0;
  const env = {
    fetch: authEnv.fetch, socket: (url: string) => new WebSocket(url), now: () => Date.now(),
    token: (force?: boolean) => auth.getAccessToken(force), persist: async () => {}, changed: () => {
      draw(); emit('guest-changed');
      if (project.taskChanges !== tasksRead) { tasksRead = project.taskChanges; readTasks(); }
    }, stale: () => {},
  };
  const project = new StreamProject(new StreamApi(env, relay, { room: link.room, stream: link.stream, token }), link.room, env, () => !!authEnv.session.getItem('yoke.sub'));

  act = () => {
    if (project.state !== 'sign-in') return project.again();
    // The link goes with the tab to the sign-in page and back, and no further.
    keepLiveLink(authEnv.session, link);
    auth.beginSignIn(true).catch(() => { takeKeptLiveLink(authEnv.session); say('sign-in', 'Sign-in couldn’t start. Try again.'); });
  };
  // Back from the sign-in page to this page as it was.
  window.addEventListener('pageshow', (e) => { if (e.persisted) takeKeptLiveLink(authEnv.session); });
  auth.onSignedOut(() => { if (project.stream.signedIn) location.replace('/'); });

  function draw() {
    const { state } = project;
    if (broken) return;
    if (OVER.includes(state)) {
      // The project leaves the page with the stream: its window, and anything it opened over it.
      for (const child of [...document.body.children]) if (child !== banner && child !== screen && child.tagName !== 'SCRIPT') child.remove();
      banner.hidden = true; screen.hidden = false;
      return say(state, state === 'sign-in' ? problem : undefined);
    }
    if (project.shown && !shown) {
      shown = true;
      // Loaded only now: the app reads its storage as it loads.
      void Promise.all([import('../components/channelsPanel'), import('../board'), import('../main')]).then(([panel, board]) => {
        channel = panel.currentChannel;
        readTasks = board.readTasksNow;
        screen.hidden = true; app.hidden = false; draw();
      }).catch(() => { broken = true; project.stop(); say('broken'); });
    }
    if (screen.hidden) {
      banner.hidden = false;
      banner.dataset.state = state;
      const words = bannerSays(state, project.listed.name || UNNAMED);
      if (banner.dataset.says !== words) { banner.dataset.says = words; banner.textContent = words; }
    } else if (!shown) say(state === 'live' ? 'opening' : state);
  }

  // Older messages are read as someone scrolls up to them.
  document.addEventListener('scroll', (e) => {
    const t = e.target;
    if (t instanceof Element && t.closest('.chat') && t.scrollTop < NEAR_TOP) void project.older(channel(link.room));
  }, { capture: true, passive: true });

  async function invoke(cmd: string, args: Record<string, any> = {}): Promise<unknown> {
    switch (cmd) {
      case 'app_mode': return { mode: 'guest', rooms: [project.view()] };
      case 'guest_view': case 'guest_open': return project.view();
      case 'list_projects': return [{ id: project.id, name: project.listed.name || UNNAMED, folder: '', kitchen: { host: 'the server', name: 'kitchen' }, chief: '', subtitle: '', remote_agent: null, improving: false }];
      case 'chat_history': return project.thread();
      case 'chat_poll': case 'chat_outbox': return { events: project.thread(), errors: [], agent_requests: [], cursor: null, full: true };
      case 'kitchen_status': return project.status();
      case 'beads_list': return project.beads();
      case 'has_beads': return project.beads().length > 0;
      case 'bead_show': return project.bead(args.bead);
      case 'bead_comments': return (await project.bead(args.bead)).comments;
      case 'guest_members': return project.members();
      case 'web_invites': return { invites: [], failed: false };
      case 'relay_up': return true;
      case 'stop_state': return { stopped: false, running: [], kitchens: [], settled: true };
      case 'agent_aliases': return [];
      case 'auth_available': return false;
      case 'auth_person': case 'room_task_changes': case 'take_join_link': case 'web_shared_item': case 'web_resume_join': return null;
      case 'log_ui': case 'set_title': case 'set_badge': case 'notify': return undefined;
      case 'open_url': {
        const url = new URL(String(args.url));
        if (url.protocol !== 'https:' && url.protocol !== 'http:') throw { kind: 'invalid', message: 'Use an HTTPS or HTTP link.' };
        window.open(url.href, '_blank', 'noopener,noreferrer');
        return undefined;
      }
      default: throw { kind: 'not_in_browser', message: "This isn't available in a live stream." };
    }
  }
  installBridge({
    invoke: invoke as Parameters<typeof installBridge>[0]['invoke'],
    listen: async (name: string, fn: (e: { payload: any }) => void) => {
      const set = listeners.get(name) ?? new Set();
      listeners.set(name, set); set.add(fn);
      return () => { set.delete(fn); };
    },
  });
  await project.open();
  draw();
}
