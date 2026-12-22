// node run.mjs ENGINE_A ENGINE_B: checks an encrypted call between two engines, then that passes for a
// replaced call open nothing. Exits non-zero if any check fails.
import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import * as playwright from "playwright-core";
import { webHeaders } from "../../web/worker.mjs";

const [A = "chromium", B = "chromium"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = "trialkey", SECRET = randomBytes(32).toString("hex");
const ip = Object.values(os.networkInterfaces()).flat().find((i) => i.family === "IPv4" && !i.internal).address;
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`); };
async function until(fn, ms = 20000) { const end = Date.now() + ms; let v; do { v = await fn().catch((e) => ({ error: e.message })); if (v?.done) return v; await sleep(400); } while (Date.now() < end); return v; }

// Passes are signed with plain HMAC-SHA256, as a Cloudflare Worker's crypto can.
const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
function sign(video, sub, ttl = 120) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ iss: KEY, sub, nbf: now - 5, exp: now + ttl, video })}`;
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}
const pass = (room, who, can = "speak") => sign({ room, roomJoin: true, canPublish: can === "speak", canPublishData: false, canSubscribe: true }, who);
const claims = (t) => JSON.parse(Buffer.from(t.split(".")[1], "base64url"));
const servers = [];
function serve(port, autoCreate) {
  const file = `lk-${port}.yaml`;
  writeFileSync(file, `port: ${port}\nbind_addresses: ["0.0.0.0"]\nlogging: { level: warn }\nrtc:\n  udp_port: ${port + 2}\n  tcp_port: ${port + 1}\n  use_external_ip: false\n  node_ip: ${ip}\nroom:\n  auto_create: ${autoCreate}\nkeys:\n  ${KEY}: ${SECRET}\n`);
  servers.push(spawn(process.env.LIVEKIT_BIN, ["--config", file], { stdio: ["ignore", "inherit", "inherit"] }));
}
async function api(method, body, video, port = 7880) {
  const r = await fetch(`http://${ip}:${port}/twirp/livekit.RoomService/${method}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${sign(video, "relay")}` }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}
const create = (name) => api("CreateRoom", { name, empty_timeout: 300, departure_timeout: 300 }, { roomCreate: true });
const drop = (room) => api("DeleteRoom", { room }, { roomCreate: true });
const rooms = async (port) => ((await api("ListRooms", {}, { roomList: true }, port)).rooms ?? []).map((r) => r.name);

// The page, under the web app's own content rules plus only the call server's address.
const built = {};
for (const [name, entry] of [["page.js", "page.js"], ["e2ee.worker.js", "node_modules/livekit-client/dist/livekit-client.e2ee.worker.mjs"]])
  built[`/${name}`] = Buffer.from((await esbuild.build({ entryPoints: [entry], bundle: true, minify: true, format: "esm", write: false })).outputFiles[0].contents);
const headers = { ...webHeaders({ relay: "https://relay-staging.yoke.is", issuer: "https://issuer.example" }) };
const WS = "ws://127.0.0.1:7880", HTTP = "http://127.0.0.1:7880";
headers["Content-Security-Policy"] = headers["Content-Security-Policy"].replace("connect-src 'self'", `connect-src 'self' ${WS} ${HTTP} ws://127.0.0.1:7980 http://127.0.0.1:7980`);
const site = http.createServer((q, r) => {
  const js = built[q.url];
  r.writeHead(200, { ...headers, "content-type": js ? "text/javascript" : "text/html" });
  r.end(js ?? '<!doctype html><button>Start</button><script type="module" src="/page.js"></script>');
}).listen(8099, "127.0.0.1");

const browsers = {}, versions = {};
async function person(engine) {
  if (!browsers[engine]) {
    const args = engine === "chromium" ? { args: ["--autoplay-policy=no-user-gesture-required"] } : engine === "firefox" ? { firefoxUserPrefs: { "media.autoplay.default": 0, "media.peerconnection.ice.loopback": true } } : {};
    browsers[engine] = await playwright[engine].launch(args);
    versions[engine] = browsers[engine].version();
  }
  const page = await (await browsers[engine].newContext()).newPage();
  page.on("pageerror", (e) => console.log(`[${engine}] page error: ${e.message}`));
  await page.goto("http://127.0.0.1:8099/");
  await page.click("button");
  await page.waitForSelector("body[data-ready]", { timeout: 10000 });
  const f = (name) => (...a) => page.evaluate(([n, x]) => window.call[n](...x), [name, a]);
  return Object.fromEntries(["facts", "notes", "join", "send", "perceives", "pass", "state", "leave"].map((n) => [n, f(n)]));
}
const near = (rgb, want) => !!rgb && rgb.every((v, i) => Math.abs(v - want[i]) < 60);
const RED = ["#e02020", [224, 32, 32]], BLUE = ["#2030e0", [32, 48, 224]];
const senses = async (p, who, rgb, hz) => { const g = await p.perceives(who); return { ...g, done: near(g?.rgb, rgb) && Math.abs((g?.hz ?? 0) - hz) < 40 && g.db > -70 }; };

const PF = `block drop quick proto udp from any to any port 7882\nblock drop quick proto tcp from any to any port 7881\nblock drop quick proto tcp from any to 127.0.0.1 port 7880\npass all no state\n`;
const fw = (flag) => {
  if (process.platform === "darwin") return void (flag === "-I" ? execFileSync("sudo", ["pfctl", "-ef", "-"], { input: PF, stdio: ["pipe", "ignore", "ignore"] }) : execFileSync("sudo", ["pfctl", "-d"], { stdio: "ignore" }));
  for (const [proto, dport] of [["udp", "7882"], ["tcp", "7881"], ["tcp", "7880"]]) execFileSync("sudo", ["iptables", flag, "INPUT", "-p", proto, "--dport", dport, ...(dport === "7880" ? ["-d", "127.0.0.1"] : []), "-j", "DROP"]); };

let failed;
try {
  serve(7880, false);
  serve(7980, true);
  await until(async () => ({ done: (await fetch(`http://${ip}:7880/`)).ok && (await fetch(`http://${ip}:7980/`)).ok }));
  const key = [...randomBytes(32)], wrong = [...randomBytes(32)];
  const a = await person(A), b = await person(B);
  console.log("engines", JSON.stringify({ A: await a.facts(), B: await b.facts() }));

  check("a pass can't make a room", !(await a.join(WS, pass("never-made", "a"), key)).ok, await rooms());
  check("control: a server that makes rooms on join lets the same pass in", (await a.join("ws://127.0.0.1:7980", pass("never-made", "a"), key)).ok);
  await a.leave();

  await create("gen-1");
  const first = { a: pass("gen-1", "a"), b: pass("gen-1", "b") };
  const joined = [await a.join(WS, first.a, key), await b.join(WS, first.b, key)];
  check("both join with encryption on", joined.every((j) => j.ok && j.encrypted), joined);
  const sent = [await a.send(RED[0], 440), await b.send(BLUE[0], 880)];
  check("both send", sent.every((s) => s.ok), sent);
  let s = await until(() => senses(b, "a", RED[1], 440));
  check(`${B} sees and hears ${A}`, s.done, s);
  s = await until(() => senses(a, "b", BLUE[1], 880));
  check(`${A} sees and hears ${B}`, s.done, s);

  const c = await person(A);
  check("someone with the wrong key joins", (await c.join(WS, pass("gen-1", "c"), wrong)).ok);
  await until(async () => ({ done: ((await c.perceives("a"))?.audioPackets ?? 0) > 100 }));
  const spied = [await senses(c, "a", RED[1], 440), await senses(c, "b", BLUE[1], 880)];
  check("they receive the audio's packets but see and hear nothing", spied.every((g) => g.audioPackets > 50 && !near(g.rgb, RED[1]) && !near(g.rgb, BLUE[1]) && !(g.db > -70)), spied);
  await c.leave();

  fw("-I");
  const cut = await until(async () => ({ done: (await b.state()) !== "connected", state: await b.state() }), 40000);
  fw("-D");
  check("control: the network drop was noticed", cut.done, cut);
  const before = (await b.perceives("a"))?.at;
  const back = await until(async () => { const g = await senses(b, "a", RED[1], 440); return { ...g, state: await b.state(), done: g.done && g.at !== before && (await b.state()) === "connected" }; }, 60000);
  check("after a network drop they see and hear each other again", back.done, back);

  // b is removed, d is made watch-only. Each holds a first pass and one the server renewed in the call.
  const d = await person(B);
  const dFirst = pass("gen-1", "d");
  await d.join(WS, dFirst, key);
  const renewed = { b: await b.pass(), d: (await until(async () => { const t = await d.pass(); return { t, done: t !== dFirst }; })).t };
  check("the server renewed both passes during the call", renewed.b !== first.b && renewed.d !== dFirst, { b: claims(renewed.b).exp - claims(first.b).exp, d: claims(renewed.d).exp - claims(dFirst).exp });
  await d.leave();
  check("control: d's renewed pass still opens the call before it is replaced", (await d.join(WS, renewed.d, key)).ok);
  check("control: removing b alone doesn't stop b's old pass", (await api("RemoveParticipant", { room: "gen-1", identity: "b" }, { room: "gen-1", roomAdmin: true })).status === 200 && (await sleep(1500), (await b.join(WS, renewed.b, key)).ok));

  const t0 = Date.now();
  const gone = await drop("gen-1");
  await create("gen-2");
  check("the old room is deleted and a new one made", gone.status === 200 && !(await rooms()).includes("gen-1"), { ms: Date.now() - t0, rooms: await rooms() });
  await until(async () => ({ done: (await b.state()) === "disconnected" && (await d.state()) === "disconnected" }));
  check("everyone is put out of the old room", (await b.state()) === "disconnected" && (await d.state()) === "disconnected" && (await a.state()) === "disconnected");
  for (const [who, p, name, t] of [["removed", b, "first", first.b], ["removed", b, "renewed", renewed.b], ["demoted", d, "first", dFirst], ["demoted", d, "renewed", renewed.d]]) {
    const r = await p.join(WS, t, key);
    check(`the ${who} person's ${name} pass opens nothing`, !r.ok && claims(t).exp > Date.now() / 1000, { ...r, secondsLeft: Math.round(claims(t).exp - Date.now() / 1000) });
  }
  const key2 = [...randomBytes(32)];
  check("a goes on in the new room", (await a.join(WS, pass("gen-2", "a2"), key2)).ok && (await a.send(RED[0], 440)).ok);
  check("d joins it to watch", (await d.join(WS, pass("gen-2", "d2", "watch"), key2)).ok);
  s = await until(() => senses(d, "a2", RED[1], 440));
  check("d still sees and hears", s.done, s);
  const spoke = await d.send(BLUE[0], 880);
  await sleep(1500);
  check("d can't speak there", !spoke.ok && !(await a.perceives("d2")), spoke);

  // Someone whose network is down while the call is replaced mustn't bring the old room back.
  fw("-I");
  await until(async () => ({ done: (await a.state()) !== "connected" }), 40000);
  await drop("gen-2");
  fw("-D");
  const lag = await until(async () => ({ state: await a.state(), done: (await a.state()) === "disconnected" }), 60000);
  await sleep(3000);
  check("someone who was offline then is put out, and the old room stays gone", lag.done && !(await rooms()).includes("gen-2"), { ...lag, rooms: await rooms() });
  console.log("page notes", JSON.stringify({ A: await a.notes(), B: await b.notes() }));
} catch (e) {
  failed = e;
  console.log("STOPPED", e.stack);
} finally {
  try { fw("-D"); } catch { /* already lifted */ }
  for (const x of Object.values(browsers)) await x.close().catch(() => {});
  servers.forEach((x) => x.kill());
  site.close();
}
const kb = (x) => Math.round(gzipSync(x).length / 1024);
console.log("SUMMARY", JSON.stringify({ pair: [A, B], versions, server: execFileSync(process.env.LIVEKIT_BIN, ["--version"]).toString().trim(), os: `${process.platform} ${os.release()}`, client: JSON.parse(readFileSync("package.json")).dependencies["livekit-client"], gzipKB: { library: kb(built["/page.js"]), worker: kb(built["/e2ee.worker.js"]) }, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).map((r) => r.name), stopped: failed?.message }));
process.exit(failed || results.some((r) => !r.ok) ? 1 : 0);
