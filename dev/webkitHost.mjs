// Opens the mock in this Mac's own WebKit (webkitHost.swift) for a check to drive: `host` builds it
// once, and each `open` is a window and a process of its own.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { starve } from './starve.mjs';

/** Build the host. `script` runs in each page before the app loads; `query` goes on the mock's address. */
export function host(script, query) {
  const dir = mkdtempSync(join(tmpdir(), 'yoke-webkit-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));
  execFileSync('swiftc', ['-swift-version', '5', '-o', join(dir, 'host'), fileURLToPath(new URL('./webkitHost.swift', import.meta.url))], { stdio: ['ignore', 'inherit', 'inherit'] });
  writeFileSync(join(dir, 'page.js'), script);

  /** A page: `js`, `glide` (a trackpad scroll, the px of each step, > 0 up, or left when `across`)
   *  and `drag` (the mouse pressed and moved for that many ms) answer when done, `pid` with its web
   *  process, `said` when the page next posts to webkit.messageHandlers.check. `front` tells the page
   *  whether its window is the one in front, `keys` types, `compose` and `commit` are an input
   *  method's, and `shot` saves a picture. `starve` pauses the page's
   *  own web process at random (starve.mjs) until the function it answers with is called, which
   *  shows what a Mac swamped by other work does to the page, without loading this one. */
  return function open() {
    const child = spawn(join(dir, 'host'), [`${process.env.YOKE_MOCK_URL}?${query}`, join(dir, 'page.js')], { stdio: ['pipe', 'pipe', 'inherit'] });
    const asked = new Map();
    let heard = null;
    let last = 0;
    createInterface({ input: child.stdout }).on('line', (line) => {
      const o = JSON.parse(line);
      if ('said' in o) return heard?.done();
      const { done, fail } = asked.get(o.id);
      if ('error' in o) fail(new Error(o.error)); else done(o.value);
    });
    child.on('exit', (code) => { for (const { fail } of [...asked.values(), ...(heard ? [heard] : [])]) fail(new Error(`The WebKit host ended (${code})`)); });
    const ask = (order) => new Promise((done, fail) => { asked.set(++last, { done, fail }); child.stdin.write(`${JSON.stringify({ id: last, ...order })}\n`); });
    let calm = null;
    return { js: (js) => ask({ js }), starve: async (spells) => (calm = starve(await ask({ pid: true }), spells)), glide: (steps, across = false) => ask({ glide: steps, across }), drag: (ms) => ask({ drag: ms }), pid: () => ask({ pid: true }), front: (front) => ask({ front }), keys: (keys) => ask({ keys }), compose: (words) => ask({ compose: words }), commit: () => ask({ commit: true }), shot: (path) => ask({ shot: path }), said: () => new Promise((done, fail) => {
      const late = setTimeout(() => fail(new Error('The page said nothing for 20 s')), 20_000);
      heard = { done: () => { clearTimeout(late); done(); }, fail: (e) => { clearTimeout(late); fail(e); } };
    }), close: () => { void calm?.().catch(() => {}); child.stdin.end(); } };
  };
}
