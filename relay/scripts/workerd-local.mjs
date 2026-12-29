// The project server on plain workerd, the open-source runtime someone hosting their own would use: no
// Wrangler, Miniflare or Cloudflare account at run time. It bundles the Worker, runs it with its data in a
// folder, and has two people on different teams use one project through the API, restarting the server
// halfway: what one of them missed meanwhile must reach them on attach-since-N.
//
//   node scripts/workerd-local.mjs
//
// fake-clerk.mjs stands in for Clerk. Nothing leaves this machine. node-local.mjs uses the same server.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** This run's own folder, deleted when it ends. */
export const dir = await mkdtemp(join(tmpdir(), "yoke-workerd-"));
const children = new Set();
let log = "";
let ending = false;
/** Starts a process in a group of its own, so what it starts ends with it. */
export const run = (command, args, env = {}, options = {}) => {
  assert(!ending, "stopped");
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true, ...options });
  child.stdout.on("data", (c) => (log += c));
  child.stderr?.on("data", (c) => (log += c));
  child.gone = new Promise((r) => child.once("exit", r));
  children.add(child);
  return child;
};
export const freePort = async () => {
  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  return port;
};
export async function until(what, check) {
  for (let i = 0; i < 100; i++) {
    const got = await check().catch(() => undefined);
    if (got) return got;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}\n${log}`);
}

/** Builds the Worker and answers its address, two signed-in people, `start`, which starts it (with
 *  `optional` settings) and answers its process, and `call`, a request as one of them. Only inside `endAfter`. */
export async function localServer(optional = []) {
  const bundle = spawnSync(process.execPath, [resolve("node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--env=", "--outdir", join(dir, "bundle")], { encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  assert.equal(bundle.status, 0, bundle.stdout + bundle.stderr);

  const [port, clerkPort] = [await freePort(), await freePort()];
  run(process.execPath, ["scripts/fake-clerk.mjs", dir, String(clerkPort)]);
  const [host, guest] = await until("the stand-in Clerk", async () => Promise.all(["host.json", "visitor.json"].map(async (f) => JSON.parse(await readFile(join(dir, f), "utf8")))));
  const settings = Object.fromEntries((await readFile(join(dir, "relay.env"), "utf8")).trim().split("\n").map((line) => {
    const [, k, v] = /^(\w+)=(.*)$/.exec(line);
    return [k, v.startsWith('"') ? JSON.parse(v) : v];
  }));

  const text = JSON.stringify;
  const files = (await readdir(join(dir, "bundle"))).filter((f) => !/\.map$|^README|^index\.js$/.test(f));
  const classes = { ROOMS: "Room", CREDITS: "CreditAccount", DIRECTORY: "Directory", MAILBOX: "Mailbox", DEPLOY_METERS: "DeployMeter", NODES: "NodeHub", NODE_DATA: "NodeData" };
  await mkdir(join(dir, "data"));
  await writeFile(join(dir, "config.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .server),
    (name = "data", disk = (path = ${text(join(dir, "data"))}, writable = true)),
    (name = "internet", network = (allow = ["public", "private"], tlsOptions = (trustBrowserCas = true))),
  ],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
);
const server :Workerd.Worker = (
  compatibilityDate = "2026-12-01",
  modules = [
    (name = "index.js", esModule = embed "bundle/index.js"),
    ${files.map((f) => `(name = ${text(`./${f}`)}, ${f.endsWith(".wasm") ? "wasm" : "text"} = embed ${text(`bundle/${f}`)}),`).join("\n    ")}
  ],
  bindings = [
    ${Object.entries(classes).map(([name, c]) => `(name = "${name}", durableObjectNamespace = "${c}"),`).join("\n    ")}
    ${[...Object.keys(settings), ...optional].map((k) => `(name = "${k}", fromEnvironment = "${k}"),`).join("\n    ")}
  ],
  durableObjectNamespaces = [${Object.values(classes).map((c) => `(className = "${c}", uniqueKey = "yoke-${c}", enableSql = true)`).join(", ")}],
  durableObjectStorage = (localDisk = "data"),
);
`);
  const base = `http://127.0.0.1:${port}`;
  const start = async (more = {}) => {
    const child = run(resolve("node_modules/.bin/workerd"), ["serve", join(dir, "config.capnp")], { ...settings, ...more });
    await until("workerd", async () => (await fetch(`${base}/api/health`)).ok);
    return child;
  };
  const call = async (who, method, path, body) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${who.token}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }) });
    const answer = await res.text();
    assert(res.ok, `${method} ${path}: ${res.status} ${answer}\n${log}`);
    return answer && JSON.parse(answer);
  };
  return { base, host, guest, start, call };
}

async function stop({ pid }) {
  // Signal 0 only asks whether anything is left in the group.
  const send = (signal) => { try { return process.kill(-pid, signal); } catch (e) { return e.code !== "ESRCH"; } };
  if (!pid || !send("SIGTERM")) return;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 50));
    if (!send(0)) return;
  }
  send("SIGKILL");
}

/** Runs `work`, then ends everything `run` started and deletes `dir`, also when a signal stops it. */
export async function endAfter(work) {
  // Listening for the signals keeps Node from quitting before the cleanup below.
  const interrupted = new Promise((_, no) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {
      process.exitCode = 128 + constants.signals[signal];
      no(new Error(`stopped by ${signal}`));
    });
  });
  try {
    await Promise.race([work(), interrupted]);
  } catch (e) {
    console.error(e);
    process.exitCode ||= 1;
  } finally {
    ending = true;
    await Promise.all([...children].map(stop));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  process.exit();
}

/** Two people on different teams share one project through `base`; `start` starts the server, which
 *  this stops halfway with SIGTERM: what one of them missed meanwhile must reach them on attach-since-N. */
export async function twoPeopleAcrossRestart({ base, host, guest, start, call }) {
  const attach = async (who, room, since) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/projects/${room}/ws`);
    const got = [];
    ws.onmessage = (e) => got.push(JSON.parse(e.data));
    await new Promise((r, no) => ((ws.onopen = r), (ws.onerror = no)));
    ws.send(JSON.stringify({ type: "auth", token: who.token, since }));
    const next = (is) => until("a message", async () => got.find(is));
    await next((m) => m.type === "live");
    return { ws, next, texts: () => got.filter((m) => m.kind === "message").map((m) => m.data.text), seq: () => Math.max(...got.map((m) => m.seq ?? 0)) };
  };

  let server = await start();
  const { room } = await call(host, "POST", "/api/rooms", { org: host.org, guest_scope: "project" });
  const write = (who, method, path, body) => call(who, method, `/api/projects/${room}${path}`, { id: randomUUID(), ...body });
  const held = await write(host, "POST", "/import", { tasks: [{ id: "old-1", title: "Brought over" }], first: true });
  await write(host, "POST", "/import/finish", held);
  await write(host, "PATCH", "/name", { name: "Garden" });
  await write(host, "POST", "/invites", { email: "vera@example.com", role: "collaborator" });
  const { invites } = await call(guest, "GET", "/api/projects");
  assert.deepEqual(invites, [{ project: room, name: "Garden", role: "collaborator", host: "Hana Host" }]);
  const { member } = await write(guest, "POST", "/join");

  const before = await attach(guest, room);
  await write(host, "POST", "/messages", { text: "before" });
  await before.next((m) => m.data?.text === "before");
  const seen = before.seq();
  before.ws.close();

  const { id: request } = await write(host, "POST", "/messages", { text: "while away", to: { member, agent: "moss" } });
  await write(host, "PATCH", "/tasks/old-1", { status: "closed" });
  server.kill("SIGTERM");
  await server.gone;
  server = await start();

  const after = await attach(guest, room, seen);
  assert.deepEqual(after.texts(), ["while away"], "only what was missed is replayed");
  await write(guest, "PATCH", `/requests/${request}`, { state: "taken" });
  await after.next((m) => m.kind === "request" && m.data.state === "taken");
  const { tasks } = await call(guest, "GET", `/api/projects/${room}/tasks`);
  assert.deepEqual(tasks.map((t) => [t.id, t.status]), [["old-1", "closed"]]);
  const { members } = await call(guest, "GET", `/api/projects/${room}/members`);
  assert.deepEqual(members.map((m) => [m.name, m.role]), [["Hana Host", "owner"], ["Vera Visitor", "collaborator"]]);
  after.ws.close();

  // A live stream's read goes through the redactor's WebAssembly.
  const [stream, token] = [randomBytes(16).toString("hex"), randomBytes(32).toString("hex")];
  await write(host, "POST", "/messages", { text: "Write to zoe@example.com" });
  await call(host, "PUT", `/api/rooms/${room}/streams/${stream}`, { visibility: "anyone", hide: true, token_hash: createHash("sha256").update(Buffer.from(token, "hex")).digest("hex") });
  const read = await fetch(`${base}/api/projects/${room}/streams/${stream}/channels/general/messages`, { headers: { "x-yoke-stream-token": token } });
  const shown = await read.text();
  assert.equal(read.status, 200, shown);
  assert.match(shown, /Write to /);
  assert(!shown.includes("zoe@example.com"), "a live stream hides an email address");
}

async function check() {
  await twoPeopleAcrossRestart(await localServer());
  console.log("PASS workerd: two people share one project's tasks, chat and mailbox, and one who was away across a server restart is sent exactly what they missed.");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await endAfter(check);
