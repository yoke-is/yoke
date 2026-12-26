// A test file's temporary folders, removed when the file ends: import mkdtempSync from here instead of node:fs.
import { mkdtempSync as make, rmSync } from "node:fs";
import { afterAll } from "vitest";

const made = new Set<string>();

export function mkdtempSync(prefix: string): string {
  const dir = make(prefix);
  made.add(dir);
  return dir;
}

function clear() {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  made.clear();
}

// A run that is stopped never reaches afterAll. A worker is told by a signal, or loses its channel when
// vitest itself was killed. Either is handled only once the test's current synchronous step ends.
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
function stopped(signal: NodeJS.Signals) {
  clear();
  forget();
  // vitest refuses process.exit in a worker, so the signal is sent again to end it as it would have.
  process.kill(process.pid, signal);
}
function forget() {
  for (const signal of signals) process.off(signal, stopped);
  process.off("disconnect", clear);
}
for (const signal of signals) process.on(signal, stopped);
process.on("disconnect", clear);

afterAll(() => {
  clear();
  forget();
});
