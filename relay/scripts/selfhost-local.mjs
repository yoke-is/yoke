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
import { packageServer } from "./package-selfhost.mjs";
import { dir, endAfter, freePort, run, twoPeopleAcrossRestart, until } from "./workerd-local.mjs";

const node = process.execPath;
const WORKERD = resolve("node_modules/.bin/workerd");
const shown = (line) => console.log(`  | ${line}`);

async function check() {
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

  const tries = [];
  for (let i = 0; i < 11; i++) tries.push((await fetch(`${base}/api/rooms`, { method: "POST", headers: { "cf-connecting-ip": `203.0.113.${i}` } })).status);
  assert.deepEqual(tries, [401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 429]);
  console.log(`PASS rate limits hold, and a client can't pose as many addresses: 11 room creations from one client, each claiming another CF-Connecting-IP, answer ${tries.join(" ")}`);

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
  assert.notEqual(plain.stdout, health, "the HTTPS socket answered plain HTTP");
  console.log(`PASS with YOKE_TLS_CERT and YOKE_TLS_KEY it serves HTTPS only: ${health.trim()}`);
}

await endAfter(check);
