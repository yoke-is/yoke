// The built web app a browser check reads. A build older than its sources would test the old app
// and pass or fail for the wrong reason, so the check stops and says how to build it.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const sources = ['src', 'public', 'web.html', 'web/manifest.webmanifest', 'src-tauri-ios/icons/ios', 'vite.web.config.ts', 'vite.config.ts', 'scripts/web-bundle-origin.ts', 'tsconfig.json', 'package.json', 'package-lock.json', 'src-tauri/agent-names.txt'];

// The files and folders under a path: deleting or renaming a file changes only its folder's time.
function paths(path) {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? paths(join(path, entry.name)) : [join(path, entry.name)]).concat(path);
}

export function webBuild() {
  const page = 'dist-web/index.html';
  const stop = (why) => {
    console.error(`${why} Run npm run build:web, then this check again.`);
    process.exit(1);
  };
  if (!existsSync(page)) stop('dist-web has no web build.');
  const built = statSync(page).mtimeMs;
  const changed = sources.filter((path) => existsSync(path)).flatMap(paths).find((path) => statSync(path).mtimeMs > built);
  if (changed) stop(`dist-web is out of date: ${changed} changed after it was built.`);
  return resolve('dist-web');
}

/** The `proxy` to launch a browser with when the check answers its requests under real addresses:
 *  it refuses everything outside this Mac. WebKit opens connections ahead of its requests, which
 *  `route()` never sees, so without it they reach the real hosts. `refused` hears each one's host. */
export async function noNetwork(refused = (_host) => {}) {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (head) => {
      refused(head.toString('latin1').split(' ')[1]);
      socket.end('HTTP/1.1 502 Refused\r\nContent-Length: 0\r\n\r\n');
    });
  });
  await new Promise((up) => server.listen(0, '127.0.0.1', up));
  server.unref();
  return { server: `http://127.0.0.1:${server.address().port}`, bypass: '127.0.0.1,localhost' };
}

/** Adds the page's uncaught errors to `errors`, but for one WebKit line that isn't one. WebKit won't
 *  start a request once its page is leaving (a reload, a link), and logs this line, which Playwright
 *  reports as a page error. An answer CORS refuses gives the same message with an empty stack, and
 *  still counts. */
export function collectErrors(page, errors) {
  const leaving = /^Fetch API cannot load https?:\S+ due to access control checks\.\n/;
  page.on('pageerror', (error) => { if (!leaving.test(error.stack)) errors.push(error.message); });
}

/** Chromium on a busy machine can refuse a screenshot with this error though the page is fine, so that
 *  alone is tried again, twice at most; any other error is thrown at once. Every screenshot, of a page
 *  or of an element, is one `screenshot` call on Playwright's connection, so checks take theirs as
 *  usual. The connection isn't public API: a new Playwright that renames it fails webBuild.test.ts. */
export function retryScreenshots(connection, wait = 500) {
  const send = connection.sendMessageToServer.bind(connection);
  const shoot = async (...call) => {
    for (let tries = 1; ; tries++) {
      try {
        return await send(...call);
      } catch (error) {
        if (tries === 3 || !/Unable to capture screenshot/.test(error.message)) throw error;
        console.log('Chromium could not take a screenshot, trying again.');
        await new Promise((done) => setTimeout(done, wait));
      }
    }
  };
  connection.sendMessageToServer = (object, method, ...rest) => (method === 'screenshot' ? shoot : send)(object, method, ...rest);
}
// Done on import: scripts/check-ui.py loads this file into every check it runs, and the checks CI runs without it import it.
retryScreenshots(chromium._connection);
