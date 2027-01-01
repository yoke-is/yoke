// The relay's calls against a real LiveKit server: someone removed from the project can't get back in to
// its call, and someone made a Viewer can't speak in it, with the passes they were given and with the ones
// the call server renewed while they were there. The rest of what the relay does for a call is in
// test/calls.test.ts, with a stand-in.
//
//   LIVEKIT_BIN=/path/to/livekit-server node scripts/calls-local.mjs
//
// The Worker runs on plain workerd, as in workerd-local.mjs. People come in with their pass alone, as
// apps do first; no media is sent, and nothing leaves this machine.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freePorts } from "./free-ports.mjs";
import { dir, endAfter, localServer, run, until } from "./workerd-local.mjs";

const bin = process.env.LIVEKIT_BIN;
if (!bin) {
  console.error("usage: LIVEKIT_BIN=/path/to/livekit-server node scripts/calls-local.mjs");
  process.exit(2);
}
const KEY = "check", SECRET = randomBytes(32).toString("hex");

/** A call server, with or without rooms made for whoever joins one. */
async function callServer(autoCreate) {
  const [port, tcp, udp] = await freePorts(3);
  const file = join(dir, `livekit-${autoCreate}.yaml`);
  await writeFile(file, `port: ${port}\nbind_addresses: ["127.0.0.1"]\nlogging: { level: warn }\nrtc:\n  tcp_port: ${tcp}\n  udp_port: ${udp}\n  use_external_ip: false\n  node_ip: 127.0.0.1\nroom:\n  auto_create: ${autoCreate}\nkeys:\n  ${KEY}: ${SECRET}\n`, { mode: 0o600 });
  run(bin, ["--config", file]);
  await until("the call server", async () => (await fetch(`http://127.0.0.1:${port}/`)).ok);
  return `ws://127.0.0.1:${port}`;
}

const claims = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
/** `claims` signed as the relay signs them. */
function sign(body) {
  const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const text = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ iss: KEY, nbf: 0, exp: Math.floor(Date.now() / 1000) + 60, ...body })}`;
  return `${text}.${createHmac("sha256", SECRET).update(text).digest("base64url")}`;
}
async function roomsAt(server) {
  const res = await fetch(`${server.replace("ws", "http")}/twirp/livekit.RoomService/ListRooms`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${sign({ video: { roomList: true } })}` }, body: "{}" });
  assert.equal(res.status, 200);
  return ((await res.json()).rooms ?? []).map((r) => r.name);
}

/** Comes in with `pass`: null when it opens nothing. `renewed` waits for the pass the server renews it
 *  with; `speaks` says whether the server takes a microphone track from them or refuses it. */
async function enter(server, pass) {
  const ws = new WebSocket(`${server}/rtc?access_token=${pass}&auto_subscribe=1&sdk=js&protocol=15&version=2.0.0`);
  ws.binaryType = "arraybuffer";
  const heard = [];
  let over = false;
  ws.onmessage = (e) => { heard.push(Buffer.from(e.data).toString("latin1")); };
  ws.onclose = () => { over = true; };
  const opened = await new Promise((r) => { ws.onopen = () => r(true); ws.onerror = () => r(false); });
  if (!opened) return null;
  // Its first message says they are in.
  await until("the call server's answer", async () => heard.length || over);
  assert(heard.length, "the call server let someone in and said nothing");
  const cid = `mic-${randomBytes(6).toString("hex")}`;
  return {
    over: () => over,
    leave: () => ws.close(),
    renewed: () => until("a renewed pass", async () => (heard.join("\n").match(/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]{43}/g) ?? []).find((t) => t !== pass)),
    async speaks() {
      const field = (n, s) => [n << 3 | 2, s.length, ...Buffer.from(s)];
      const track = [...field(1, cid), ...field(2, "mic"), 3 << 3, 0, 6 << 3, 0, 8 << 3, 2];
      ws.send(Uint8Array.from([4 << 3 | 2, track.length, ...track]));
      // Both answers repeat the cid: field 6 says the track was taken, field 22 that it was refused.
      const answer = await until("an answer about the track", async () => heard.find((m) => m.includes(cid) && (m.startsWith("\x32") || m.startsWith("\xb2\x01"))));
      return answer.startsWith("\x32");
    },
  };
}

async function check() {
  const [server, open] = [await callServer(false), await callServer(true)];
  const relay = await localServer(["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"]);
  const { base, host, guest, call } = relay;

  // The setting the relay needs, and that its check sees the difference.
  const never = (video) => sign({ sub: "p_x", video: { room: `never-${randomBytes(4).toString("hex")}`, roomJoin: true, ...video } });
  assert.equal(await enter(server, never({ roomCreate: false })), null, "a pass to a room nobody made opens nothing");
  const stranger = await enter(open, never({ roomCreate: false }));
  assert(stranger, "control: a server that makes rooms on join lets the same pass in");
  stranger.leave();

  const share = async (invited) => {
    const { room } = await call(host, "POST", "/api/rooms", { org: host.org, guest_scope: "project" });
    const admit = async (role) => {
      const { secret } = await call(host, "POST", `/api/rooms/${room}/invites`, { role });
      const { member } = await call(invited, "POST", `/api/rooms/${room}/redeem`, { invite: secret });
      await call(host, "POST", `/api/rooms/${room}/members/${member}/admit`);
      return member;
    };
    const ask = async (who, body) => {
      const res = await fetch(`${base}/api/rooms/${room}/call`, { method: "POST", headers: { authorization: `Bearer ${who.token}` }, body: JSON.stringify({ seat: who === host ? "s_host" : "s_guest", ...body }) });
      const text = await res.text();
      return { status: res.status, ...(text && JSON.parse(text)) };
    };
    return { room, admit, ask };
  };
  const live = (p, id, gen) => until(`generation ${gen}`, async () => {
    const got = await p.ask(host, { op: "join", id });
    return got.status === 200 && got.gen === gen && got;
  });

  let child = await relay.start({ LIVEKIT_URL: open, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET });
  const shut = await share(guest);
  assert.deepEqual(await shut.ask(host, { op: "start" }), { status: 404, error: "calls_off" }, "calls stay off with a server that makes rooms on join");
  child.kill("SIGTERM");
  await child.gone;

  child = await relay.start({ LIVEKIT_URL: server, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET });
  for (const change of ["removed", "demoted"]) {
    const p = await share(guest);
    const member = await p.admit("collaborator");
    const started = await p.ask(host, { op: "start" });
    assert.equal(started.status, 200, JSON.stringify(started));
    const theirs = await p.ask(guest, { op: "join", id: started.id });
    assert.equal(theirs.can, "speak");
    const [a, b] = [await enter(server, started.pass), await enter(server, theirs.pass)];
    assert(a && b, "both come in");
    assert(await b.speaks(), "control: they can speak");
    const renewed = await b.renewed();
    assert.equal(claims(renewed).sub, theirs.p);
    b.leave();
    const back = await enter(server, renewed);
    assert(back, "control: the renewed pass opens the call until it is replaced");
    const [room] = await roomsAt(server);

    if (change === "removed") await call(host, "DELETE", `/api/rooms/${p.room}/members/${member}`);
    else await p.admit("viewer");
    const next = await live(p, started.id, 2);
    assert(!(await roomsAt(server)).includes(room), "the old room is gone once the call is live");
    await until("everyone to be put out of the old room", async () => a.over() && back.over());
    for (const [which, pass] of Object.entries({ first: theirs.pass, renewed })) {
      assert(claims(pass).exp > Date.now() / 1000, `the ${which} pass hasn't simply run out`);
      assert.equal(await enter(server, pass), null, `someone ${change} can't get in with their ${which} pass`);
    }
    assert(await enter(server, next.pass), "whoever stays goes on in the new room");
    const again = await p.ask(guest, { op: "join", id: started.id });
    if (change === "removed") assert.deepEqual(again, { status: 403, error: "not_member" });
    else {
      assert.equal(again.can, "watch");
      const watching = await enter(server, again.pass);
      assert(watching, "a Viewer comes in to watch");
      assert.equal(await watching.speaks(), false, "and can't speak");
      const kept = await watching.renewed();
      watching.leave();
      const still = await enter(server, kept);
      assert(still, "their renewed pass lets them watch");
      assert.equal(await still.speaks(), false, "and still not speak");
    }
    assert.equal((await p.ask(host, { op: "end", id: started.id })).status, 204);
    await until("the ended call's room to go", async () => !(await roomsAt(server)).length);
  }
  console.log("PASS calls: against a real call server, nobody removed got back in and nobody demoted could speak, with first and renewed passes.");
}

await endAfter(check);
