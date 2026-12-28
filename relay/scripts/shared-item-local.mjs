// Run the shared item and shared video pages' browser checks (dev/sharedItem.check.mjs and
// dev/sharedVideo.check.mjs, or only the one named, as in `-- sharedVideo`) against this relay on loopback,
// with the fake Clerk. Everything it starts or writes is gone when it ends, passed, failed or
// interrupted, except the check's screenshots (YOKE_SCREENSHOTS names their folder).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const relay = fileURLToPath(new URL("..", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Listening for the signals keeps Node from quitting before the cleanup below.
const interrupted = new Promise((_, reject) => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {
    process.exitCode = 128 + constants.signals[signal];
    reject(new Error("stopped by " + signal));
  });
});

const children = [];
let log = "";
/** Start a Node script in a process group of its own, so what it starts can be stopped with it. */
function start(args, stdio, env) {
  const child = spawn(process.execPath, args, { cwd: relay, detached: true, stdio, env: { ...process.env, ...env } });
  for (const out of [child.stdout, child.stderr]) out?.on("data", (c) => { log += c; });
  child.ended = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code, signal) => resolve(code ?? signal)); });
  children.push(child);
  return child;
}

async function until(what, child, ready) {
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(100)) {
    assert(child.exitCode === null && child.signalCode === null, `${what} stopped before it was ready`);
    if (await ready()) return;
  }
  throw new Error(`${what} was not ready in 60 seconds`);
}

async function stop({ pid }) {
  // Signal 0 only asks whether anything is left in the group.
  const send = (signal) => { try { return process.kill(-pid, signal); } catch (e) { return e.code !== "ESRCH"; } };
  if (!pid || !send("SIGTERM")) return;
  for (const deadline = Date.now() + 5000; Date.now() < deadline; await sleep(50)) if (!send(0)) return;
  send("SIGKILL");
}

async function freePort() {
  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  return port;
}

async function check(dir) {
  const [port, clerkPort] = [await freePort(), await freePort()];
  const origin = `http://127.0.0.1:${port}`;
  const clerk = start(["scripts/fake-clerk.mjs", dir, String(clerkPort), origin], ["ignore", "pipe", "pipe"]);
  // It says so once every fixture file is written.
  await until("The fake Clerk", clerk, () => log.includes("fake Clerk on "));

  // With the staging domain in its config, wrangler dev gives the relay that origin for a loopback request.
  const config = (await readFile(join(relay, "wrangler.toml"), "utf8"))
    .replace(/^routes = .*custom_domain.*\n/m, "")
    .replace('main = "src/index.ts"', `main = ${JSON.stringify(join(relay, "src/index.ts"))}`);
  assert(!/^[^#\n]*custom_domain/m.test(config), "wrangler.toml's custom domain is left out");
  // Videos need a bucket, which wrangler.toml doesn't name yet; this one is a folder under `dir`.
  await writeFile(join(dir, "wrangler.toml"), config + '\n[[r2_buckets]]\nbinding = "VIDEOS"\nbucket_name = "yoke-videos-local"\n');
  const worker = start(["node_modules/wrangler/bin/wrangler.js", "dev", "--local", "--env=", "-c", join(dir, "wrangler.toml"),
    "--env-file", join(dir, "relay.env"), "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0",
    "--persist-to", join(dir, "state"), "--show-interactive-dev-session=false"], ["ignore", "pipe", "pipe"],
    { WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false", CLOUDFLARE_INCLUDE_PROCESS_ENV: "false", TMPDIR: dir });
  await until("The relay", worker, () => fetch(origin + "/api/health", { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false));

  for (const name of process.argv[2] ? [process.argv[2]] : ["sharedItem", "sharedVideo"]) {
    const ended = await start([`../dev/${name}.check.mjs`, origin, dir], "inherit").ended;
    assert.equal(ended, 0, `dev/${name}.check.mjs failed`);
  }
}

const dir = await mkdtemp(join(tmpdir(), "yoke-shared-item-"));
try {
  await Promise.race([check(dir), interrupted]);
} catch (error) {
  console.error(`${error.message}\nThe relay's and fake Clerk's last output:\n${log.slice(-3000)}`);
  process.exitCode ||= 1;
} finally {
  // Newest first: the check closes its browser while the relay still answers.
  for (const child of children.reverse()) await stop(child);
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
process.exit();
