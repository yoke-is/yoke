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
import { get } from "node:http";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { frontHeaders } from "../selfhost/front.mjs";
import limiter, { MAX_KEYS } from "../selfhost/ratelimit.js";
import { freePorts } from "./free-ports.mjs";
import { noticesFor, packageServer, SECRET_SHAPES } from "./package-selfhost.mjs";
import { dir, endAfter, run, twoPeopleAcrossRestart, until } from "./workerd-local.mjs";

const node = process.execPath;
const WORKERD = resolve("node_modules/.bin/workerd");
const shown = (line) => console.log(`  | ${line}`);
/** A GET /api/health with the given headers, through node:http, which lets a test set Host. */
const fetchStatus = (base, headers) => new Promise((done, no) => get(`${base}/api/health`, { headers }, (r) => (r.resume(), done(r.statusCode))).on("error", no));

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
    const full = limiter({ limit: 1, period: 60 });
    for (let i = 0; i < MAX_KEYS; i++) await full.limit({ key: `k${i}` });
    assert.equal((await full.limit({ key: "one-more" })).success, true, "past MAX_KEYS live windows a new key still gets one");
    assert.equal((await full.limit({ key: `k${MAX_KEYS - 1}` })).success, false, "the newer windows keep their counts");
    assert.equal((await full.limit({ key: "k0" })).success, true, "the oldest window made room, so k0 starts over");
  } finally {
    Date.now = realNow;
  }
  console.log("PASS the stand-in rate limiter: a fixed window per key, a fresh one after the period, and the oldest window dropped once the map is full.");
}

function frontDoor() {
  const spoofed = { host: "yoke.example", "cf-connecting-ip": "198.51.100.9", "x-forwarded-proto": "https" };
  assert.deepEqual(frontHeaders(spoofed, "::ffff:203.0.113.4", { proxied: false, tls: false }), { host: "yoke.example", "cf-connecting-ip": "203.0.113.4", "x-forwarded-proto": "http" });
  assert.deepEqual(frontHeaders(spoofed, "2001:db8::1", { proxied: false, tls: true }), { host: "yoke.example", "cf-connecting-ip": "2001:db8:0:0::", "x-forwarded-proto": "https" });
  assert.deepEqual(frontHeaders(spoofed, "10.0.0.2", { proxied: true, tls: false }), spoofed);
  assert.deepEqual(frontHeaders({ host: "yoke.example" }, "10.0.0.2", { proxied: true, tls: false }), { host: "yoke.example", "cf-connecting-ip": "10.0.0.2", "x-forwarded-proto": "http" });
  assert.equal(frontHeaders({ "cf-connecting-ip": "198.51.100.9, 10.0.0.2" }, "10.0.0.2", { proxied: true, tls: false })["cf-connecting-ip"], "10.0.0.2", "a proxy's list is not an address");
  console.log("PASS the front door replaces a client's own CF-Connecting-IP and X-Forwarded-Proto with what it saw, and keeps a trusted proxy's.");
  // An IPv6 client usually holds a whole /64, so the per-address limits count that /64 as one address.
  const client = (remote, headers = {}, proxied = false) => frontHeaders(headers, remote, { proxied, tls: false })["cf-connecting-ip"];
  assert.equal(client("2001:db8:aa:1::1"), "2001:db8:aa:1::");
  assert.equal(client("2001:0db8:00aa:0001:ffff:1:2:3"), "2001:db8:aa:1::", "two addresses in one /64 are one key");
  assert.equal(client("2001:db8:aa:2::1"), "2001:db8:aa:2::", "the next /64 is another");
  assert.equal(client("2001:db8::"), "2001:db8:0:0::");
  assert.equal(client("::1"), "0:0:0:0::");
  assert.equal(client("fe80::1%en0"), "fe80:0:0:0::");
  assert.equal(client("64:ff9b::198.51.100.7"), "64:ff9b:0:0::");
  assert.equal(client("::ffff:203.0.113.4"), "203.0.113.4", "an IPv4 client stays its own address");
  assert.equal(client("203.0.113.4"), "203.0.113.4");
  // However a proxy writes an IPv4-mapped address, it is that IPv4 client, not one shared ::/64.
  assert.equal(client("::ffff:cb00:7104"), "203.0.113.4");
  assert.equal(client("::FFFF:CB00:7105"), "203.0.113.5", "another IPv4 client is another key");
  assert.equal(client("0:0:0:0:0:ffff:203.0.113.4"), "203.0.113.4");
  assert.equal(client("0000:0000:0000:0000:0000:ffff:cb00:7104"), "203.0.113.4");
  assert.equal(client("::ffff:0:cb00:7104"), "0:0:0:0::", "an IPv4-translated address is not a mapped one");
  assert.equal(client("10.0.0.2", { "cf-connecting-ip": "2001:db8:aa:1:2:3:4:5" }, true), "2001:db8:aa:1::", "so does an address a trusted proxy names");
  assert.equal(client("10.0.0.2", { "cf-connecting-ip": "::ffff:198.51.100.9" }, true), "198.51.100.9");
  console.log("PASS the front door counts an IPv6 client by its /64 and an IPv4 client by its address.");
}

function secretShapes() {
  const fakes = ["sk", "live", "x".repeat(24)].join("_") + " " + ["pk", "live", "y".repeat(24)].join("_") + " " + ["re", "a".repeat(8), "b".repeat(24)].join("_") + " " + "-----BEGIN PRIVATE KEY-----\n" + "M".repeat(64);
  for (const shape of SECRET_SHAPES) assert(shape.test(fakes), `${shape} misses its kind of key`);
  const code = `re_register_handler_function(); pkcs8.indexOf("-----BEGIN PRIVATE KEY-----") !== 0; const sk_test_ = 1;`;
  for (const shape of SECRET_SHAPES) assert(!shape.test(code), `${shape} matches ordinary code`);
}

/** Yoke's own files, a package with several files, and files nobody has listed a notice for. */
function bundledNotices() {
  const names = (inputs, files) => noticesFor(inputs, files).map(([name]) => name.split(" ")[0]);
  assert.deepEqual(names(["src/index.ts", "../src/invitePath.ts"], ["index.js", "ab-yoke-logo.svg", "ab-sign-in.html"]), [], "Yoke's own files need no notice");
  assert.deepEqual(names(["node_modules/jose/a.js", "node_modules/jose/b.js"], []), ["jose"], "a package is named once");
  for (const f of ["ab-plow.svg", "ab-other.wasm"]) assert.throws(() => noticesFor([], [f]), /no license notice listed/, `${f} would ship without a notice`);
}

async function check() {
  await limiterAlone();
  secretShapes();
  bundledNotices();
  frontDoor();
  const { tarball, version } = packageServer(join(dir, "package"));
  const unpacked = join(dir, "fresh");
  await mkdir(unpacked);
  const untar = spawnSync("tar", ["-xzf", tarball, "-C", unpacked], { encoding: "utf8" });
  assert.equal(untar.status, 0, untar.stderr);
  const folder = join(unpacked, "yoke-server");
  const launcher = join(folder, "yoke-server.mjs");
  const notices = readFileSync(join(folder, "THIRD-PARTY-LICENSES.txt"), "utf8");
  for (const notice of ["Copyright (c) 2018 Filip Skokan", "Copyright © 2017 Microlink", "Copyright (c) 2023 LobeHub", "Lucide Icons and Contributors", "CC0 1.0 Universal", "regex-automata 0.", "UNICODE LICENSE V3", "UNICODE, INC. LICENSE AGREEMENT", "The Rust standard library"]) assert(notices.includes(notice), `the download leaves out "${notice}"`);
  assert(readFileSync(join(folder, "COPYRIGHT-library.html"), "utf8").includes("Copyright notices for The Rust Standard Library"), "the download leaves out the notices of Rust's own library");
  console.log("PASS the download carries the license notices of what it bundles.");
  console.log(`packaged ${tarball.replace(dir, "$TMP")} (${readdirSync(folder).join(", ")})`);
  const clean = { PATH: process.env.PATH, WORKERD };
  const once = (env, args = []) => spawnSync(node, [launcher, ...args], { encoding: "utf8", env: { ...clean, ...env } });

  const bare = once({});
  assert.equal(bare.status, 2, bare.stdout + bare.stderr);
  for (const k of ["CLERK_ISSUER", "CLERK_AUDIENCE", "CLERK_SECRET_KEY", "CLERK_PUBLISHABLE_KEY"]) assert.match(bare.stderr, new RegExp(`  ${k}: `));
  console.log("PASS refuses to start without its sign-in settings:");
  bare.stderr.trim().split("\n").forEach(shown);

  const [port, clerkPort, tlsPort] = await freePorts(3);
  run(node, ["scripts/fake-clerk.mjs", dir, String(clerkPort)]);
  const [host, guest] = await until("the stand-in Clerk", async () => Promise.all(["host.json", "visitor.json"].map(async (f) => JSON.parse(await readFile(join(dir, f), "utf8")))));
  // Without the stand-in's mailbox key, so the launcher makes and keeps its own.
  const signIn = (await readFile(join(dir, "relay.env"), "utf8")).trim().replace(/^SIGNUP_MAILBOX_KEY=.*\n?/m, "") + `\nCLERK_PUBLISHABLE_KEY=pk_test_${Buffer.from("fake-clerk.test$").toString("base64url")}\n`;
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

  const misaddressed = once({ NODE_SERVER_ORIGIN: "yoke.example.com" });
  assert.equal(misaddressed.status, 2);
  assert.match(misaddressed.stderr, /NODE_SERVER_ORIGIN should be the address people reach this server at, with no path, query, fragment or user name, such as https:\/\/yoke\.example\.com, not yoke\.example\.com\./);
  for (const bad of ["localhost:8787", "https://yoke.example.com/join", "ftp://yoke.example.com", "https://me@yoke.example.com", "https://yoke.example.com/?"])
    assert.equal(once({ NODE_SERVER_ORIGIN: bad }, ["--print-config"]).status, 2, `NODE_SERVER_ORIGIN=${bad} is refused`);
  for (const good of ["https://Yoke.Example.com/", "https://yoke.example.com:443", "http://127.0.0.1:8787"])
    assert.equal(once({ NODE_SERVER_ORIGIN: good }, ["--print-config"]).status, 0, `NODE_SERVER_ORIGIN=${good} is taken`);
  console.log("PASS refuses a NODE_SERVER_ORIGIN that isn't an address:");
  shown(misaddressed.stderr.trim());

  const damaged = join(dir, "damaged-data");
  await mkdir(damaged, { mode: 0o700 });
  writeFileSync(join(damaged, "signup-mailbox.key"), "", { mode: 0o600 });
  const empty = once({ YOKE_DATA: damaged });
  assert.equal(empty.status, 2, empty.stdout + empty.stderr);
  assert.match(empty.stderr, /signup-mailbox\.key is empty\. Put back the key from a backup/);
  console.log("PASS refuses to start with an empty sign-up mailbox key rather than forget which mailboxes had credits:");
  shown(empty.stderr.trim());

  const config = once({}, ["--print-config"]);
  assert.equal(config.status, 0, config.stderr);
  assert.match(config.stdout, /^# Requests come in on http:\/\/127\.0\.0\.1:8787 /);
  assert.match(config.stdout, /sockets = \[\(name = "http", address = "unix:<run>\/workerd\.sock", http = \(forwardedProtoHeader = "x-forwarded-proto"\)/);
  assert.match(config.stdout, /\(name = "CLERK_SECRET_KEY", fromEnvironment = "CLERK_SECRET_KEY"\)/);
  assert(!config.stdout.includes(fakeSecret), "a secret's value is written into the config");
  assert.match(config.stdout, /\(name = "ROOMS_RL", wrapped = \(moduleName = "yoke-internal:ratelimit"/);
  console.log("PASS by default it listens on 127.0.0.1:8787 only, workerd only on a private socket behind it, and every secret comes from the environment:");
  config.stdout.split("\n").filter((l) => /^# |sockets =|CLERK_SECRET_KEY|ROOMS_RL/.test(l)).forEach((l) => shown(l.trim()));

  const base = `http://127.0.0.1:${port}`;
  const start = async () => {
    const env = { ...clean, YOKE_LISTEN: `127.0.0.1:${port}`, NODE_SERVER_ORIGIN: `http://127.0.0.1:${port}` };
    const child = run(node, [launcher], env, { env });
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
  assert.equal((await call(guest, "GET", "/api/credits")).balance_units, 100_000_000, "a new person starts with the sign-up credits");
  assert.match(readFileSync(join(data, "signup-mailbox.key"), "utf8"), /^[0-9a-f]{64}$/, "the mailbox key is kept in YOKE_DATA");
  console.log("PASS a new person starts with the 100 sign-up credits, under a mailbox key the server made and keeps in YOKE_DATA.");
  console.log(`PASS two people on different teams share one project on the unpacked server ${version}: tasks, members, chat and an agent request outlast a restart, and the one who was away is sent exactly what they missed.`);

  // One connection: an upgrade workerd refuses, then room creations each claiming another address. Only the
  // refusal may come back: the connection closes, so none of the rest reaches workerd unexamined.
  const raw = await new Promise((done, no) => {
    const s = connect(port, "127.0.0.1", () => {
      s.write(`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nContent-Length: 5\r\n\r\n`);
      for (let i = 0; i < 11; i++) s.write(`POST /api/rooms HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCF-Connecting-IP: 198.51.100.${i}\r\nContent-Length: 0\r\n\r\n`);
    });
    s.setTimeout(15_000, () => no(new Error("the refused upgrade got no answer: its Content-Length went on to workerd")));
    let got = "";
    s.on("data", (c) => (got += c)).on("close", () => done(got)).on("error", no);
  });
  assert.deepEqual(raw.match(/HTTP\/1\.1 \d+/g), ["HTTP/1.1 200"], `after a refused upgrade: ${raw}`);
  const misdirected = await fetchStatus(base, { host: "evil.example" });
  assert.equal(misdirected, 421, "a Host other than NODE_SERVER_ORIGIN's is refused");
  console.log("PASS a refused WebSocket upgrade closes its connection, so requests after it can't reach workerd unexamined; a Host other than NODE_SERVER_ORIGIN's gets 421.");
  const tries = [];
  for (let i = 0; i < 11; i++) tries.push((await fetch(`${base}/api/rooms`, { method: "POST", headers: { "cf-connecting-ip": `203.0.113.${i}` } })).status);
  assert.deepEqual(tries, [401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 429]);
  console.log(`PASS the limit per address counts the client's real address: 11 anonymous room creations from this machine, each claiming another CF-Connecting-IP, answer ${tries.join(" ")}`);

  const openssl = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:FALSE", "-keyout", join(dir, "tls.key"), "-out", join(dir, "tls.crt")], { encoding: "utf8" });
  assert.equal(openssl.status, 0, openssl.stderr);
  const tlsEnv = { ...clean, YOKE_LISTEN: `127.0.0.1:${tlsPort}`, YOKE_TLS_CERT: join(dir, "tls.crt"), YOKE_TLS_KEY: join(dir, "tls.key"), YOKE_DATA: join(dir, "tls-data") };
  const tls = run(node, [launcher], tlsEnv, { env: tlsEnv });
  tls.stdout.on("data", (c) => String(c).trim().split("\n").forEach(shown));
  const health = await until("the HTTPS server", async () => {
    // -f: until workerd is up, the front answers 502, which isn't the health answer.
    const got = spawnSync("curl", ["-fsk", "--max-time", "2", `https://127.0.0.1:${tlsPort}/api/health`], { encoding: "utf8" });
    return got.status === 0 && got.stdout;
  });
  const plain = spawnSync("curl", ["-s", "--max-time", "2", `http://127.0.0.1:${tlsPort}/api/health`], { encoding: "utf8" });
  // Any failure but 7 (refused) or 28 (timed out): the socket is up, as the HTTPS requests before and after show.
  assert(![0, 7, 28].includes(plain.status), `plain HTTP to the HTTPS socket: curl exit ${plain.status}, ${plain.stdout}`);
  const again = spawnSync("curl", ["-sk", "--max-time", "2", `https://127.0.0.1:${tlsPort}/api/health`], { encoding: "utf8" });
  assert.equal(again.stdout, health);
  console.log(`PASS with YOKE_TLS_CERT and YOKE_TLS_KEY it serves HTTPS only: ${health.trim()}`);
}

await endAfter(check);
