import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { mkdtempSync } from "./temp-folder";

const helper = fileURLToPath(new URL("./temp-folder.ts", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Run a test file that makes a folder and then does `body`, and return its exit code and the folders left. */
async function run(body: string, stop?: NodeJS.Signals) {
  // The real path: vitest finds no test files under a linked root, such as macOS's /var.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "temp-folder-")));
  const temp = join(root, "temp");
  const ready = join(root, "ready");
  mkdirSync(temp);
  // A config of its own, so the inner run waits for no heavy-work slot.
  writeFileSync(join(root, "vitest.config.mjs"), "export default { test: { globals: true } };\n");
  writeFileSync(
    join(root, "inner.test.js"),
    `import { execFileSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { mkdtempSync } from ${JSON.stringify(helper)};
it("inner", async () => {
  writeFileSync(mkdtempSync(${JSON.stringify(join(temp, "x-"))}) + "/file", "");
  writeFileSync(${JSON.stringify(`${ready}.part`)}, String(process.pid));
  renameSync(${JSON.stringify(`${ready}.part`)}, ${JSON.stringify(ready)});
  ${body}
}, 60_000);
`,
  );
  // Its own process group, so a stop reaches the worker too, as Ctrl-C in a terminal does. Its own
  // temporary root, as a stopped vitest leaves folders of its own there.
  const env = { ...process.env, TMPDIR: root };
  const child = spawn(process.execPath, [vitest, "run", "--root", root], { stdio: "ignore", detached: true, env });
  const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
  try {
    if (stop) {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), 30_000);
      expect(readdirSync(temp)).toHaveLength(1);
      // SIGKILL ends vitest alone: the worker finds out by losing its channel.
      process.kill(stop === "SIGKILL" ? child.pid! : -child.pid!, stop);
    }
    const code = await ended;
    if (stop) await vi.waitFor(() => expect(readdirSync(temp)).toEqual([]), 10_000);
    const worker = Number(readFileSync(ready, "utf8"));
    if (stop !== "SIGKILL") await vi.waitFor(() => expect(alive(worker)).toBe(false), 10_000);
    return { code, left: readdirSync(temp) };
  } finally {
    // A worker that outlived vitest, when it was killed alone or this failed.
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // None did.
    }
  }
}

it.concurrent("removes a test file's folders when it passes and when it fails", async () => {
  const [passed, failed] = await Promise.all([run(""), run('throw new Error("no");')]);
  expect(passed).toEqual({ code: 0, left: [] });
  expect(failed).toEqual({ code: 1, left: [] });
}, 60_000);

// A test that never yields handles no signal in JavaScript, so this one shows the stop ends it at once.
const busy = 'for (;;) { try { execFileSync("sleep", ["0.2"]); } catch {} }';
const waiting = "await new Promise((done) => setTimeout(done, 50_000));";
for (const [signal, name, body] of [
  ["SIGINT", "a busy", busy],
  ["SIGTERM", "a busy", busy],
  ["SIGTERM", "a waiting", waiting],
  ["SIGKILL", "a waiting", waiting],
] as const) {
  it.concurrent(`removes them when ${name} run is stopped by ${signal}`, async () => {
    expect((await run(body, signal)).left).toEqual([]);
  }, 60_000);
}
