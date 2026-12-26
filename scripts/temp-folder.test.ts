import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { mkdtempSync } from "./temp-folder";

const helper = fileURLToPath(new URL("./temp-folder.ts", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));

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
    `import { writeFileSync } from "node:fs";
import { mkdtempSync } from ${JSON.stringify(helper)};
it("inner", async () => {
  writeFileSync(mkdtempSync(${JSON.stringify(join(temp, "x-"))}) + "/file", "");
  writeFileSync(${JSON.stringify(ready)}, "");
  ${body}
}, 60_000);
`,
  );
  // Its own process group, so a stop reaches the worker too, as Ctrl-C in a terminal does.
  const child = spawn(process.execPath, [vitest, "run", "--root", root], { stdio: "ignore", detached: true });
  const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
  if (stop) {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), 30_000);
    expect(readdirSync(temp)).toHaveLength(1);
    // SIGKILL ends vitest alone: the worker finds out by losing its channel.
    process.kill(stop === "SIGKILL" ? child.pid! : -child.pid!, stop);
  }
  const code = await ended;
  if (stop) await vi.waitFor(() => expect(readdirSync(temp)).toEqual([]), 10_000);
  // A worker that outlived vitest would wait out its test.
  try {
    process.kill(-child.pid!, "SIGKILL");
  } catch {
    // None did.
  }
  return { ran: existsSync(ready), code, left: readdirSync(temp) };
}

it.concurrent("removes a test file's folders when it passes and when it fails", async () => {
  const [passed, failed] = await Promise.all([run(""), run('throw new Error("no");')]);
  expect(passed).toEqual({ ran: true, code: 0, left: [] });
  expect(failed).toEqual({ ran: true, code: 1, left: [] });
}, 60_000);

for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
  it.concurrent(`removes them when the run is stopped by ${signal}`, async () => {
    const { ran, left } = await run("await new Promise((done) => setTimeout(done, 50_000));", signal);
    expect({ ran, left }).toEqual({ ran: true, left: [] });
  }, 60_000);
}
