// A test file's temporary folders, removed when the file ends: import mkdtempSync from here instead of node:fs.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync as make, rmSync } from "node:fs";
import { afterAll } from "vitest";

const made = new Set<string>();
let cleaner: ChildProcess | undefined;

// A worker that is stopped never reaches afterAll, and a signal listener here would be worse than the
// folders: a synchronous test holds it back, and vitest's worker then outlives the stop. So a process
// of its own, out of reach of a Ctrl-C, reads the folders' names and removes them once this one is gone,
// which closes the pipe. What the test started may still be writing, so it tries twice.
const script = 'while IFS= read -r dir; do set -- "$@" "$dir"; done; rm -rf -- "$@" || { sleep 1; rm -rf -- "$@"; }';

export function mkdtempSync(prefix: string): string {
  const dir = make(prefix);
  made.add(dir);
  if (!cleaner) {
    cleaner = spawn("sh", ["-c", script, "sh"], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    // Without it the folders still go when the file ends.
    cleaner.on("error", () => {});
    cleaner.stdin?.on("error", () => {});
    cleaner.unref();
  }
  cleaner.stdin?.write(`${dir}\n`);
  return dir;
}

function clear() {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  made.clear();
}

// When only vitest itself is killed, its worker lives on without a channel and keeps the pipe open.
process.on("disconnect", clear);

afterAll(() => {
  clear();
  cleaner?.stdin?.end();
  cleaner = undefined;
});
