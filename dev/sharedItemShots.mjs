// Screenshots of the relay's shared item page: a task, an epic and a message, then its sign-in tab
// before and after signing in, each at desktop and phone widths, light and dark.
//   scripts/slot.sh -- node dev/sharedItemShots.mjs OUT_DIR [SNAPSHOT.json]
// With SNAPSHOT.json (what the host's Mac seals: kind, id, title, text, …) it shoots that item alone.
// The pages are the relay's own, with their real headers and CSP. Everything is answered here, with
// made-up data: no relay, Clerk or other service is contacted, and any other request fails the run.
import { randomBytes, webcrypto } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const [out, file] = process.argv.slice(2);
if (!out) throw new Error('usage: node dev/sharedItemShots.mjs OUT_DIR [SNAPSHOT.json]');

const refs = [
  { id: 'demo-7k2', epic: true, status: 'in_progress', priority: 1 },
  { id: 'demo-7k2.1', status: 'done', priority: 2, size: 'S' },
  { id: 'demo-7k2.2', status: 'in_progress', priority: 1, size: 'M' },
  { id: 'demo-7k2.3', status: 'blocked', needs_you: true, priority: 0, size: 'L' },
  { id: 'demo-7k2.4', status: 'blocked', priority: 3 },
];
const mentions = [{ name: 'finch', agent: 'claude' }, { name: 'wren', agent: 'codex' }, { name: 'Mary', photo: 'https://img.clerk.com/mary' }, { name: 'Sam' }];
const snapshots = file ? { item: JSON.parse(await readFile(file, 'utf8')) } : {
  task: {
    kind: 'task', id: 'demo-7k2.2', title: 'Keep a voice note when the connection drops', project: 'Acme Notes',
    status: 'in_progress', priority: 1, size: 'M', risk: 'medium', labels: ['voice', 'offline'], parent: 'demo-7k2', refs, mentions,
    text: 'A note recorded offline is lost. Keep it on the Mac and send it later.\n\n## Done when\n- @finch has a test that drops the connection\n- demo-7k2.3 can reuse the queue\n\nRun `npm test` first.',
  },
  epic: {
    kind: 'epic', id: 'demo-7k2', title: 'Voice notes that never get lost', project: 'Acme Notes', status: 'in_progress', priority: 1,
    labels: ['voice'], children: refs.slice(1).map((r) => r.id), task_counts: { blocked: 2, in_progress: 1, done: 4 }, refs,
    text: 'Talk instead of typing, and trust that every note arrives.',
  },
  message: {
    kind: 'message', id: 'demo-message', title: 'Message from finch', project: 'Acme Notes', level: 'full', refs, mentions,
    text: '**Done:** demo-7k2.1 is in.\n\n[A] @Mary and [R] @wren decide demo-7k2.3 next; [C] @Sam.\n\n| Case | Result |\n| --- | --- |\n| Offline | Kept |\n| Online | Sent |\n\n```\nnpm test -- voice\n```\n\nWrite to \uE000e16\uE001 with questions.',
  },
};

const ORIGIN = 'https://relay.example.test'; // https, or the page has no crypto.subtle.
const ISSUER = 'https://clerk.example.test';
const ROOM = randomBytes(16).toString('hex');
const CHANNEL = randomBytes(16).toString('hex');
const env = {
  CLERK_ISSUER: ISSUER, CLERK_AUDIENCE: 'demo', DEPLOY_LOGIN_ORIGIN: ORIGIN,
  CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from(`${new URL(ISSUER).hostname}$`).toString('base64url')}`,
};

// The Worker imports these as text (the Text rule in relay/wrangler.toml).
const { outputFiles } = await build({
  stdin: {
    contents: 'export * from "./relay/src/sharedItemPage"; export { authLogo } from "./relay/src/sign-in";',
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'esm', write: false, loader: { '.svg': 'text', '.html': 'text' },
  plugins: [{ name: 'client-text', setup: (b) => b.onLoad({ filter: /-client\.js$/ }, async ({ path }) => ({ contents: await readFile(path, 'utf8'), loader: 'text' })) }],
});
const relay = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

const answers = new Map();
const pages = [];
for (const [name, snapshot] of Object.entries(snapshots)) {
  const id = randomBytes(16).toString('hex');
  const [key, iv] = [randomBytes(32), randomBytes(12)];
  const aes = await webcrypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const cipher = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, Buffer.from(JSON.stringify(snapshot)));
  const sealed = Buffer.concat([iv, Buffer.from(cipher)]).toString('base64url');
  answers.set(`${ORIGIN}/s/${ROOM}/${id}`, () => relay.sharedItemPage(ROOM, id, 'https://app.example.test'));
  answers.set(`${ORIGIN}/api/rooms/${ROOM}/shares/${id}`, () => Response.json({ sealed }));
  pages.push({ name, url: `${ORIGIN}/s/${ROOM}/${id}#k=${key.toString('base64url')}`, ready: (page) => page.locator('main:has(.reply)').waitFor() });
}
answers.set('https://img.clerk.com/mary', () => new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path fill="#2f6fd6" d="M0 0h1v1H0z"/></svg>', { headers: { 'content-type': 'image/svg+xml' } }));
if (!file) {
  const auth = `${ORIGIN}/s/auth/${CHANNEL}`;
  answers.set(auth, () => relay.sharedItemSignIn(env, CHANNEL, false));
  answers.set(`${auth}/token`, () => relay.sharedItemSignIn(env, CHANNEL, true));
  answers.set(`${ORIGIN}/auth-logo.svg`, () => relay.authLogo());
  // Clerk's own script, signed in only on the page that finishes sign-in.
  answers.set(`${ISSUER}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, () => new Response(
    `const on = location.pathname.endsWith('/token'); window.Clerk = { load: async () => {}, user: on ? { fullName: 'Mary' } : null, session: on ? { getToken: async () => 'demo' } : null };`,
    { headers: { 'content-type': 'text/javascript', 'access-control-allow-origin': '*' } }));
  pages.push({ name: 'sign-in', url: auth, ready: (page) => page.locator('button[type="submit"]:enabled').waitFor() });
  pages.push({ name: 'signed-in', url: `${auth}/token`, ready: async (page) => {
    await page.getByText('Signed in. Opening the shared item…').waitFor();
    // The item tab's answer, for a member.
    await page.evaluate(([channel, href]) => new BroadcastChannel(`yoke-item-share:${channel}`).postMessage({ done: { reply: true, links: [{ label: 'Open in app', href }] } }),
      [CHANNEL, `yoke://shared-item?room=${ROOM}&kind=task&id=demo-7k2.2`]);
    await page.getByRole('link', { name: 'Open in app' }).waitFor();
  } });
}

await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
    for (const colorScheme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport, colorScheme, deviceScaleFactor: 2 });
      const problems = [];
      await context.route('**/*', async (route) => {
        const url = route.request().url().split('#')[0];
        const answer = answers.get(url)?.();
        if (!answer) {
          problems.push(`unexpected request: ${url}`);
          return route.abort();
        }
        await route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
      });
      for (const { name, url, ready } of pages) {
        const page = await context.newPage();
        const shot = `${name}-${size}-${colorScheme}.png`;
        page.on('pageerror', (e) => problems.push(e.message));
        // A CSP refusal is a console error too.
        page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
        await page.goto(url);
        await ready(page).catch((e) => problems.push(e.message));
        await page.waitForFunction(() => [...document.images].every((i) => i.complete));
        const image = await page.screenshot({ fullPage: true });
        if (problems.length) throw new Error(`${shot}: ${problems.join('\n')}`);
        await writeFile(join(out, shot), image);
        console.log(join(out, shot));
        await page.close();
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
}
