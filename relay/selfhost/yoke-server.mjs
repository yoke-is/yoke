#!/usr/bin/env node
// Runs a Yoke server on workerd, the open-source Workers runtime, on your own machine:
//
//   node yoke-server.mjs [--print-config]
//
// Settings come from the environment, and from yoke-server.env next to this file when it exists (or
// the file YOKE_ENV_FILE names). It refuses to start without its sign-in settings, listens on
// 127.0.0.1:8787 unless YOKE_LISTEN says otherwise, and keeps its data in ./data (YOKE_DATA).
// Only Node's own modules are used here; workerd comes from `npm install` in this folder or WORKERD.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { constants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serveFront } from "./front.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const say = (line) => console.log(`yoke-server: ${line}`);
const fail = (why) => {
  console.error(`yoke-server: ${why}`);
  process.exit(2);
};

const envFile = process.env.YOKE_ENV_FILE || join(here, "yoke-server.env");
if (existsSync(envFile)) {
  if (process.platform !== "win32" && statSync(envFile).mode & 0o077) fail(`${envFile} holds secrets but others on this machine can read it: run chmod 600 on it.`);
  process.loadEnvFile(envFile);
} else if (process.env.YOKE_ENV_FILE) fail(`no settings file at ${envFile}.`);
const env = process.env;

// Sign-in is your own Clerk instance. Every one of these must be set, or nobody could sign in.
const REQUIRED = {
  CLERK_ISSUER: "your Clerk instance's Frontend API URL (https://...)",
  CLERK_AUDIENCE: "the OAuth application's client id the Yoke app signs in with",
  CLERK_SECRET_KEY: "the instance's secret key (sk_...), to look up people and organizations",
  CLERK_PUBLISHABLE_KEY: "the instance's publishable key (pk_...), for the sign-in page",
};
// What else the server reads. Anything not listed (hosted Yoke's deploys, credits, Memory, speech) stays off.
const OPTIONAL = [
  "CLERK_JWT_KEY", "CLERK_MAC_AUDIENCE", "CLERK_API_URL", "CLERK_DOMAIN_ISSUERS",
  "CLERK_ALT_ISSUER", "CLERK_ALT_AUDIENCE", "CLERK_ALT_JWT_KEY", "CLERK_ALT_MAC_AUDIENCE", "CLERK_ALT_SECRET_KEY", "CLERK_ALT_PUBLISHABLE_KEY",
  "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_TOPIC", "APNS_KEY",
  "RESEND_API_KEY", "INVITE_FROM",
  "LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET",
  "PROJECT_REQUEST_DAYS", "PROJECT_ID_DAYS", "NODE_PING_SECONDS", "NODE_OFFLINE_SECONDS", "LEASE_MINUTES", "AUTH_TIMEOUT_MS",
  "WEB_JOIN_RELAY", "NODE_SERVER_ORIGIN",
  // Made and kept in the data folder when unset (below), so credits work with no setting of yours.
  "SIGNUP_MAILBOX_KEY",
];

const missing = Object.keys(REQUIRED).filter((k) => !env[k]?.trim());
if (missing.length) fail(`not starting: these sign-in settings are not set:\n${missing.map((k) => `  ${k}: ${REQUIRED[k]}`).join("\n")}\nPut them in ${envFile} (see yoke-server.env.example) or the environment.`);
let issuer;
try {
  issuer = new URL(env.CLERK_ISSUER);
} catch {
  fail("CLERK_ISSUER is not a URL.");
}
if (issuer.protocol !== "https:") fail("CLERK_ISSUER must be an https:// address.");

const listen = env.YOKE_LISTEN || "127.0.0.1:8787";
const parsed = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(listen);
if (!parsed || Number(parsed[3]) > 65535) fail(`YOKE_LISTEN should be host:port, as in 127.0.0.1:8787 or [::1]:8787, not ${listen}.`);
const host = parsed[1] ?? parsed[2];
const loopback = host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
const [certFile, keyFile] = [env.YOKE_TLS_CERT, env.YOKE_TLS_KEY];
if (!certFile !== !keyFile) fail("set both YOKE_TLS_CERT and YOKE_TLS_KEY, or neither.");
const tls = !!certFile;
const proxied = env.YOKE_TRUST_PROXY === "1";
// Sign-in tokens travel with every request, so anything off this machine must reach the server over HTTPS.
if (!loopback && !tls && !proxied)
  fail(`not starting: ${listen} is reachable from other machines, and the Yoke app's sign-in tokens must not cross a network unencrypted. HTTPS is needed: set YOKE_TLS_CERT and YOKE_TLS_KEY, or put a reverse proxy that serves HTTPS in front of a loopback YOKE_LISTEN (or set YOKE_TRUST_PROXY=1 when that proxy reaches this server over a private network).`);
// Paired Macs sign their connections to this origin, and the front door serves only its host.
let origin = env.NODE_SERVER_ORIGIN?.trim();
if (origin) {
  let url;
  try { url = new URL(origin); } catch {}
  const bare = url && /^https?:$/.test(url.protocol) && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
  if (!bare || /[?#]$/.test(origin))
    fail(`NODE_SERVER_ORIGIN should be the address people reach this server at, with no path, query, fragment or user name, such as https://yoke.example.com, not ${origin}.`);
  // Written the way the server builds it, so a capital letter, a default port or a trailing slash doesn't count as another address.
  env.NODE_SERVER_ORIGIN = origin = url.origin;
}

const data = resolve(env.YOKE_DATA || join(here, "data"));

const manifest = JSON.parse(readFileSync(join(here, "worker", "manifest.json"), "utf8"));
const settings = [...Object.keys(REQUIRED), ...OPTIONAL].filter((k) => env[k]?.trim());
const text = JSON.stringify;
const modules = readdirSync(join(here, "worker")).filter((f) => f !== "index.js" && f !== "manifest.json" && f !== "ratelimit.js");
// --print-config shows the config without running it.
const printOnly = process.argv.includes("--print-config");
const workerd = env.WORKERD || join(here, "node_modules", ".bin", process.platform === "win32" ? "workerd.cmd" : "workerd");
let certificate;
if (!printOnly) {
  if (!existsSync(workerd)) fail(`workerd is not installed: run \`npm install\` in ${here} once (or set WORKERD to a workerd binary).`);
  try {
    if (tls) certificate = { cert: readFileSync(certFile), key: readFileSync(keyFile) };
  } catch (e) {
    fail(`can't read the TLS certificate or key: ${e.message}`);
  }
  // A folder this makes is private to you; one you made yourself keeps its own permissions.
  if (!existsSync(data)) mkdirSync(data, { recursive: true, mode: 0o700 });
  else if (process.platform !== "win32" && statSync(data).mode & 0o077) say(`warning: others on this machine can read ${data}, which holds every project in plain text: run chmod 700 on it.`);
  // Keys the names of the records of which mailboxes had their sign-up credits; without it no new
  // account gets them. Kept with the data it names, so a backup of the folder keeps it too.
  if (!env.SIGNUP_MAILBOX_KEY?.trim()) {
    const keyFile = join(data, "signup-mailbox.key");
    if (!existsSync(keyFile)) {
      // Written whole beside it, then renamed into place, so the file never exists half written.
      const draft = `${keyFile}.${process.pid}`;
      writeFileSync(draft, randomBytes(32).toString("hex"), { mode: 0o600 });
      renameSync(draft, keyFile);
    }
    env.SIGNUP_MAILBOX_KEY = readFileSync(keyFile, "utf8").trim();
    if (!env.SIGNUP_MAILBOX_KEY) fail(`${keyFile} is empty. Put back the key from a backup of ${data}, or delete the file to start a new one, which forgets which mailboxes already had their sign-up credits.`);
    if (!settings.includes("SIGNUP_MAILBOX_KEY")) settings.push("SIGNUP_MAILBOX_KEY");
  }
}
// workerd listens only on a socket in a folder private to this run; front.mjs takes the requests on
// YOKE_LISTEN and passes them on with the client's address and protocol, which workerd can't see itself.
const run = printOnly ? "<run>" : mkdtempSync(join(tmpdir(), "yoke-server-"));
const socketPath = join(run, "workerd.sock");
// A Unix socket's path has room for about 100 bytes.
if (Buffer.byteLength(socketPath) > 100) fail(`the temp folder's path is too long for workerd's socket (${socketPath}): set TMPDIR to a short folder such as /tmp.`);
// Outbound requests reach public addresses only. YOKE_ALLOW_LOCAL_FETCH=1 opens this machine and its network
// too, for a stand-in Clerk in tests; a server others use never needs it.
const localFetch = env.YOKE_ALLOW_LOCAL_FETCH === "1";
const outbound = localFetch ? `["public", "private", "local"]` : `["public"]`;

const config = `# Requests come in on ${tls ? "https" : "http"}://${listen} (front.mjs).
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .server),
    (name = "data", disk = (path = ${text(data)}, writable = true)),
    (name = "internet", network = (allow = ${outbound}, tlsOptions = (trustBrowserCas = true))),
  ],
  sockets = [(name = "http", address = ${text(`unix:${socketPath}`)}, http = (forwardedProtoHeader = "x-forwarded-proto"), service = "main")],
  extensions = [(modules = [(name = "yoke-internal:ratelimit", esModule = embed "/ratelimit.js", internal = true)])],
);
const server :Workerd.Worker = (
  compatibilityDate = ${text(manifest.compatibilityDate)},
  modules = [
    (name = "index.js", esModule = embed "/index.js"),
    ${modules.map((f) => `(name = ${text(`./${f}`)}, ${f.endsWith(".wasm") ? "wasm" : "text"} = embed ${text(`/${f}`)}),`).join("\n    ")}
  ],
  bindings = [
    ${Object.entries(manifest.durableObjects).map(([name, c]) => `(name = ${text(name)}, durableObjectNamespace = ${text(c)}),`).join("\n    ")}
    ${Object.entries(manifest.rateLimits).map(([name, { limit, period }]) => `(name = ${text(name)}, wrapped = (moduleName = "yoke-internal:ratelimit", innerBindings = [(name = "limit", json = "${limit}"), (name = "period", json = "${period}")])),`).join("\n    ")}
    ${settings.map((k) => `(name = ${text(k)}, fromEnvironment = ${text(k)}),`).join("\n    ")}
  ],
  durableObjectNamespaces = [${Object.values(manifest.durableObjects).map((c) => `(className = ${text(c)}, uniqueKey = ${text(`yoke-${c}`)}, enableSql = true)`).join(", ")}],
  durableObjectStorage = (localDisk = "data"),
);
`;
if (printOnly) {
  process.stdout.write(config);
  process.exit(0);
}
writeFileSync(join(run, "config.capnp"), config, { mode: 0o600 });
const clean = () => rmSync(run, { recursive: true, force: true });

// workerd sees only what it serves: the system's own variables, and the settings it binds.
const system = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SystemRoot"].filter((k) => env[k] !== undefined);
const childEnv = Object.fromEntries([...system, ...settings].map((k) => [k, env[k]]));
const child = spawn(workerd, ["serve", join(run, "config.capnp"), "-I", join(here, "worker")], { env: childEnv, stdio: "inherit" });
const forwarded = new Set();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => (forwarded.add(signal), child.kill(signal)));
child.on("error", (e) => {
  clean();
  fail(`could not run workerd: ${e.message}`);
});
let front;
try {
  front = serveFront({ host, port: Number(parsed[3]), socketPath, proxied, origin, ...certificate });
} catch (e) {
  child.kill("SIGTERM");
  clean();
  fail(`can't serve HTTPS with that certificate and key: ${e.message}`);
}
front.on("error", (e) => {
  child.kill("SIGTERM");
  clean();
  fail(`could not listen on ${listen}: ${e.message}`);
});
child.on("exit", (code, signal) => {
  front.close();
  clean();
  // Stopped by a signal sent to this launcher is a clean stop; any other (a crash, an out-of-memory kill) is a
  // failure, so a supervisor restarts it.
  process.exit(code ?? (forwarded.has(signal) ? 0 : 128 + (constants.signals[signal] ?? 0)));
});

say(`Yoke server ${manifest.version} on ${tls ? "https" : "http"}://${listen}, data in ${data}`);
say(`sign-in: ${issuer.origin}; settings set: ${settings.join(", ")}`);
if (localFetch) say("YOKE_ALLOW_LOCAL_FETCH=1: the server can reach this machine and its local network. Use it only for tests.");
if (!tls) say(loopback
  ? "only this machine can reach it. To let others in, serve it over HTTPS: a reverse proxy with a certificate, or YOKE_TLS_CERT and YOKE_TLS_KEY. Yoke apps and invite links need an https:// address."
  : "plain HTTP behind the proxy you trust (YOKE_TRUST_PROXY=1): that proxy must serve HTTPS and overwrite CF-Connecting-IP and X-Forwarded-Proto with its own values, never pass a client's through.");
