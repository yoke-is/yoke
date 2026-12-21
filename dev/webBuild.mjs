// The built web app a browser check reads. A build older than its sources would test the old app
// and pass or fail for the wrong reason, so the check stops and says how to build it.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const sources = ['src', 'public', 'web.html', 'vite.web.config.ts', 'vite.config.ts', 'scripts/web-bundle-origin.ts', 'tsconfig.json', 'package.json', 'package-lock.json', 'src-tauri/agent-names.txt'];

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
