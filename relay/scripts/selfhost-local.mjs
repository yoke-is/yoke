// The self-hosted download end to end on this machine: package it, unpack the tarball into a fresh folder
// and run it with only its own launcher, as someone hosting their own server would. Checks its safe
// defaults (no start without sign-in settings, a readable settings file or plain HTTP off this machine;
// loopback by default; HTTPS when given a certificate), then has two people on different teams share one
// project across a restart of the server, and checks the rate limits it brings.
//
//   node scripts/selfhost-local.mjs
//
// fake-clerk.mjs stands in for Clerk; data goes in a temp folder deleted at the end. Nothing leaves this machine.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import limiter, { MAX_KEYS, UNKNOWN_SHARE } from "../selfhost/ratelimit.js";
import { packageServer, SECRET_SHAPES } from "./package-selfhost.mjs";
import { dir, endAfter, freePort, run, twoPeopleAcrossRestart, until } from "./workerd-local.mjs";

const node = process.execPath;
const WORKERD = resolve("node_modules/.bin/workerd");
const shown = (line) => console.log(`  | ${line}`);

/** The stand-in rate limiter on its own, on a clock this sets. */
async function limiterAlone() {
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const rl = limiter({ limit: 2, period: 60 });
    const ok = async (key) => (await rl.limit({ key })).success;
    assert.deepEqual([await ok("rooms:user_a"), await ok("rooms:user_a"), await ok("rooms:user_a"), await ok("rooms:user_b")], [true, true, false, true]);
    now += 59_999;
    assert.equal(await ok("rooms:user_a"), false, "the window lasts its period");
    now += 1;
    assert.equal(await ok("rooms:user_a"), true, "a new window starts after it");
    assert.equal(UNKNOWN_SHARE, 10);
    const shared = [];
    for (let i = 0; i < 21; i++) shared.push(await ok("join:unknown"));
    assert.deepEqual([shared.filter(Boolean).length, shared[19], shared[20]], [20, true, false], "a key with no address is capped at ten times the limit");
    const full = limiter({ limit: 1, period: 60 });
    for (let i = 0; i < MAX_KEYS; i++) await full.limit({ key: `k${i}` });
    assert.equal((await full.limit({ key: "one-more" })).success, false, "past MAX_KEYS live windows a new key is refused");
    now += 60_000;
    assert.equal((await full.limit({ key: "one-more" })).success, true, "ended windows make room");
  } finally {
    Date.now = realNow;
  }
  console.log("PASS the stand-in rate limiter: a fixed window per key, a fresh one after the period, a coarse cap for an unknown address, and a cap on live keys.");
}

function secretShapes() {
  const fakes = ["sk", "live", "x".repeat(24)].join("_") + " " + ["pk", "live", "y".repeat(24)].join("_") + " " + ["re", "a".repeat(8), "b".repeat(24)].join("_") + " " + "-----BEGIN PRIVATE KEY-----\n" + "M".repeat(64);
  for (const shape of SECRET_SHAPES) assert(shape.test(fakes), `${shape} misses its kind of key`);
  const code = `re_register_handler_function(); pkcs8.indexOf("-----BEGIN PRIVATE KEY-----") !== 0; const sk_test_ = 1;`;
  for (const shape of SECRET_SHAPES) assert(!shape.test(code), `${shape} matches ordinary code`);
}

async function check() {
  await limiterAlone();
  secretShapes();
  const { tarball, version } = packageServer(join(dir, "package"));
  const unpacked = join(dir, "fresh");
  await mkdir(unpacked);
  const untar = spawnSync("tar", ["-xzf", tarball, "-C", unpacked], { encoding: "utf8" });
  assert.equal(untar.status, 0, untar.stderr);
  const folder = join(unpacked, "yoke-server");
  const launcher = join(folder, "yoke-server.mjs");
  console.log(`packaged ${tarball.replace(dir, "$TMP")} (${readdirSync(folder).join(", ")})`);
  const clean = { PATH: process.env.PATH, WORKERD };
  const once = (env, args = []) => spawnSync(node, [launcher, ...args], { encoding: "utf8", env: { ...clean, ...env } });

  const bare = once({});
  assert.equal(bare.status, 2, bare.stdout + bare.stderr);
  for (const k of ["CLERK_ISSUER", "CLERK_AUDIENCE", "CLERK_SECRET_KEY", "CLERK_PUBLISHABLE_KEY"]) assert.match(bare.stderr, new RegExp(`  ${k}: `));
  console.log("PASS refuses to start without its sign-in settings:");
  bare.stderr.trim().split("\n").forEach(shown);

  const [port, clerkPort, tlsPort] = [await freePort(), await freePort(), await freePort()];
  run(node, ["scripts/fake-clerk.mjs", dir, String(clerkPort)]);
  const [host, guest] = await until("the stand-in Clerk", async () => Promise.all(["host.json", "visitor.json"].map(async (f) => JSON.parse(await readFile(join(dir, f), "utf8")))));
  const signIn = (await readFile(join(dir, "relay.env"), "utf8")).trim() + `\nCLERK_PUBLISHABLE_KEY=pk_test_${Buffer.from("fake-clerk.test$").toString("base64url")}\n`;
  const fakeSecret = /^CLERK_SECRET_KEY=(.*)$/m.exec(signIn)[1];
  const data = join(dir, "data");
  const envFile = join(folder, "yoke-server.env");
  writeFileSync(envFile, `${signIn}YOKE_DATA=${data}\nYOKE_ALLOW_LOCAL_FETCH=1\n`, { mode: 0o644 });
  chmodSync(envFile, 0o644);
  const readable = once({});
  assert.equal(readable.status, 2);
  assert.match(readable.stderr, /others on this machine can read it: run chmod 600/);
  console.log("PASS refuses a settings file others can read:");
  shown(readable.stderr.trim());
  chmodSync(envFile, 0o600);

  const open = once({ YOKE_LISTEN: `0.0.0.0:${port}` });
  assert.equal(open.status, 2);
  assert.match(open.stderr, /HTTPS is needed/);
  console.log("PASS refuses plain HTTP on an address other machines reach:");
  shown(open.stderr.trim());

  const config = once({}, ["--print-config"]);
  assert.equal(config.status, 0, config.stderr);
  assert.match(config.stdout, /sockets = \[\(name = "http", address = "127\.0\.0\.1:8787", http = \(injectRequestHeaders = \[\(name = "cf-connecting-ip"\)\]\)/);
  assert.match(config.stdout, /\(name = "CLERK_SECRET_KEY", fromEnvironment = "CLERK_SECRET_KEY"\)/);
  assert(!config.stdout.includes(fakeSecret), "a secret's value is written into the config");
  assert.match(config.stdout, /\(name = "ROOMS_RL", wrapped = \(moduleName = "yoke-internal:ratelimit"/);
  console.log("PASS by default it listens on 127.0.0.1:8787 only, drops a client's own CF-Connecting-IP, and takes every secret from its environment:");
  config.stdout.split("\n").filter((l) => /sockets =|CLERK_SECRET_KEY|ROOMS_RL/.test(l)).forEach((l) => shown(l.trim()));
  const proxy = once({ YOKE_TRUST_PROXY: "1", YOKE_LISTEN: "10.0.0.5:8787" }, ["--print-config"]);
  assert.equal(proxy.status, 0, proxy.stderr);
  assert.match(proxy.stdout, /address = "10\.0\.0\.5:8787", http = \(forwardedProtoHeader = "x-forwarded-proto"\)/);
  assert(!/injectRequestHeaders/.test(proxy.stdout), "behind a trusted proxy the forwarded address is kept");
  console.log("PASS behind a trusted proxy (YOKE_TRUST_PROXY=1) it keeps the proxy's CF-Connecting-IP and X-Forwarded-Proto.");

  const base = `http://127.0.0.1:${port}`;
  const start = async () => {
    const child = run(node, [launcher], { ...clean, YOKE_LISTEN: `127.0.0.1:${port}` }, { env: { ...clean, YOKE_LISTEN: `127.0.0.1:${port}` } });
    child.stdout.on("data", (c) => String(c).trim().split("\n").forEach(shown));
    await until("the server", async () => (await fetch(`${base}/api/health`)).ok);
    return child;
  };
  const call = async (who, method, path, body) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${who.token}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }) });
    const answer = await res.text();
    assert(res.ok, `${method} ${path}: ${res.status} ${answer}`);
    return answer && JSON.parse(answer);
  };
  const starts = [];
  await twoPeopleAcrossRestart({ base, host, guest, call, start: async () => (starts.push(Date.now()), start()) });
  assert.equal(starts.length, 2, "the server restarted once");
  assert(readdirSync(data, { recursive: true }).some((f) => /\.sqlite$/.test(String(f))), "projects are kept in YOKE_DATA");
  console.log(`PASS two people on different teams share one project on the unpacked server ${version}: tasks, members, chat and an agent request outlast a restart, and the one who was away is sent exactly what they missed.`);

  const anonymous = [];
  for (let i = 0; i < 101; i++) anonymous.push((await fetch(`${base}/api/rooms`, { method: "POST", headers: { "cf-connecting-ip": `203.0.113.${i}` } })).status);
  assert.deepEqual([anonymous.filter((s) => s === 401).length, anonymous[100]], [100, 429], "a client's own CF-Connecting-IP is dropped, and all clients share one coarse limit");
  const create = async (who) => (await fetch(`${base}/api/rooms`, { method: "POST", headers: { authorization: `Bearer ${who.token}`, "content-type": "application/json" }, body: JSON.stringify({ org: who.org }) })).status;
  // The flood above used up the coarse limit room creation shares; wait out its window.
  await new Promise((r) => setTimeout(r, 61_000));
  const hosts = [];
  for (let i = 0; i < 11; i++) hosts.push(await create(host));
  assert.deepEqual(hosts, [201, 201, 201, 201, 201, 201, 201, 201, 201, 201, 429]);
  assert.notEqual(host.token, guest.token);
  assert.equal(await create(guest), 201, "one person's limit leaves the next person alone");
  console.log(`PASS rate limits: 101 anonymous room creations, each claiming another CF-Connecting-IP, answer 401 x${anonymous.filter((s) => s === 401).length} then 429 (one coarse limit for clients with no known address); a minute later one person's 11 answer ${hosts.join(" ")}, and another person can still make one.`);

  const openssl = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:FALSE", "-keyout", join(dir, "tls.key"), "-out", join(dir, "tls.crt")], { encoding: "utf8" });
  assert.equal(openssl.status, 0, openssl.stderr);
  const tlsEnv = { ...clean, YOKE_LISTEN: `127.0.0.1:${tlsPort}`, YOKE_TLS_CERT: join(dir, "tls.crt"), YOKE_TLS_KEY: join(dir, "tls.key"), YOKE_DATA: join(dir, "tls-data") };
  const tls = run(node, [launcher], tlsEnv, { env: tlsEnv });
  tls.stdout.on("data", (c) => String(c).trim().split("\n").forEach(shown));
  const health = await until("the HTTPS server", async () => {
    const got = spawnSync("curl", ["-sk", "--max-time", "2", `https://127.0.0.1:${tlsPort}/api/health`], { encoding: "utf8" });
    return got.status === 0 && got.stdout;
  });
  const plain = spawnSync("curl", ["-s", "--max-time", "2", `http://127.0.0.1:${tlsPort}/api/health`], { encoding: "utf8" });
  // 1: a TLS reply read as HTTP/0.9, 52: empty reply, 56: connection reset. Not 7 (refused) or 28 (timed out): the socket is up, as the HTTPS
  // request just before and the one after show.
  assert([1, 52, 56].includes(plain.status), `plain HTTP to the HTTPS socket: curl exit ${plain.status}, ${plain.stdout}`);
  const again = spawnSync("curl", ["-sk", "--max-time", "2", `https://127.0.0.1:${tlsPort}/api/health`], { encoding: "utf8" });
  assert.equal(again.stdout, health);
  console.log(`PASS with YOKE_TLS_CERT and YOKE_TLS_KEY it serves HTTPS only: ${health.trim()}`);
}

await endAfter(check);
