// Multiplayer check against the staging relay with two real Clerk test-mode accounts on different
// teams: a host shares a project room (guest_scope=project), a guest joins it as Viewer (its sends
// are refused), is moved up to Collaborator on its open socket, and frames pass both ways.
//
// 1. Sign in two Clerk test-mode addresses (name+clerk_test@domain, code 424242), each on its own
//    team, with scripts/clerk-sign-in-e2e.mjs in `app` mode and YOKE_TOKEN_OUT=<new file>:
//      YOKE_TOKEN_OUT=/tmp/host.json  node scripts/clerk-sign-in-e2e.mjs app host+clerk_test@… …
//      YOKE_TOKEN_OUT=/tmp/guest.json node scripts/clerk-sign-in-e2e.mjs app guest+clerk_test@… …
// 2. Before the tokens' "exp": node relay/scripts/project-smoke.mjs /tmp/host.json /tmp/guest.json
// 3. Delete both token files.
//
// YOKE_RELAY defaults to staging; anything but staging or a local relay is refused. Prints no
// tokens. JOIN_LINK_OUT=<new file> also saves a Collaborator join link there, for joining by hand.
import { readFileSync, writeFileSync } from "node:fs";
const base = (process.env.YOKE_RELAY ?? "https://relay-staging.yoke.is").replace(/\/$/, "");
const relay = new URL(base);
if (!(relay.origin === "https://relay-staging.yoke.is" || (relay.protocol === "http:" && relay.hostname === "127.0.0.1")))
  throw new Error(`refusing relay ${relay.origin}: staging or 127.0.0.1 only`);
const [hostFile, guestFile] = process.argv.slice(2);
if (!hostFile || !guestFile) throw new Error("usage: node relay/scripts/project-smoke.mjs <host token file> <guest token file>");
const host = JSON.parse(readFileSync(hostFile, "utf8"));
const guest = JSON.parse(readFileSync(guestFile, "utf8"));
for (const [who, t] of [["host", host], ["guest", guest]])
  if (t.exp && t.exp * 1000 < Date.now()) throw new Error(`the ${who} token has expired: sign in again`);
const ok = (c, what) => { if (!c) throw new Error(`FAIL: ${what}`); console.log(`ok   ${what}`); };
async function call(path, { method = "POST", token, body } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
}
function socket(room, token) {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/rooms/${room}/ws`);
  const inbox = [], waiters = [];
  ws.onmessage = (e) => (waiters.length ? waiters.shift()(JSON.parse(e.data)) : inbox.push(JSON.parse(e.data)));
  const next = (pred = () => true) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timed out waiting for a frame")), 8000);
    const take = (m) => (pred(m) ? (clearTimeout(t), resolve(m)) : waiters.unshift(take));
    const i = inbox.findIndex(pred);
    if (i >= 0) { clearTimeout(t); return resolve(inbox.splice(i, 1)[0]); }
    waiters.push(take);
  });
  const open = new Promise((r) => ws.addEventListener("open", r));
  return { ws, next, send: (m) => ws.send(JSON.stringify(m)), auth: async () => { await open; ws.send(JSON.stringify({ type: "auth", token })); return next((m) => m.type === "hello"); } };
}

ok(host.org !== guest.org, "host and guest are on different teams");
const created = await call("/api/rooms", { token: host.token, body: { org: host.org, kind: "project", guest_scope: "project" } });
ok(created.status === 201 && created.data.guest_scope === "project", "host shares a project room (guest_scope=project)");
const { room } = created.data;
ok((await call("/api/rooms", { token: guest.token, body: { org: host.org } })).status === 403, "guest can't create rooms in the host's team");

const viewerInv = await call(`/api/rooms/${room}/invites`, { token: host.token, body: { role: "viewer" } });
ok(viewerInv.status === 201 && viewerInv.data.role === "viewer", "host makes a Viewer invite");
const red = await call(`/api/rooms/${room}/redeem`, { token: guest.token, body: { invite: viewerInv.data.secret } });
ok(red.status === 201 && red.data.role === "viewer" && red.data.member.startsWith("user_"), "guest from another team redeems it as Viewer");
ok((await call(`/api/rooms/${room}/redeem`, { token: guest.token, body: { invite: viewerInv.data.secret } })).status === 403, "the link works once");
ok((await call(`/api/rooms/${room}/invites`, { token: guest.token, body: {} })).status === 403, "a Viewer guest can't invite");
ok((await call(`/api/rooms/${room}/members/${red.data.member}/admit`, { token: host.token })).status === 204, "host admits the guest");

const h = socket(room, host.token), g = socket(room, guest.token);
ok((await h.auth()).role === "host", "host socket authenticates as host");
const hello = await g.auth();
ok(hello.role === "guest" && hello.admitted === true && hello.access === "viewer", "guest socket: admitted, access viewer");
g.send({ type: "send", body: "dmlld2VyIHRyaWVz" });
const refused = await g.next((m) => m.type === "error" || m.error);
ok(JSON.stringify(refused).includes("viewer"), `Viewer's send is refused (${JSON.stringify(refused)})`);

const collabInv = await call(`/api/rooms/${room}/invites`, { token: host.token, body: { role: "collaborator" } });
const red2 = await call(`/api/rooms/${room}/redeem`, { token: guest.token, body: { invite: collabInv.data.secret } });
ok(red2.status === 201 && red2.data.role === "collaborator", "a Collaborator invite moves the same guest up");
ok((await call(`/api/rooms/${room}/members/${red.data.member}/admit`, { token: host.token })).status === 204, "host admits the guest again at the higher role");
const again = await g.next((m) => m.type === "hello" && m.access === "collaborator" && m.admitted === true);
ok(again.access === "collaborator", "the guest's open socket is told its new role");
g.send({ type: "send", body: "Y29sbGFib3JhdG9yIHNheXMgaGk=" });
const got = await h.next((m) => m.type === "send");
ok(got.from === red.data.member && got.body === "Y29sbGFib3JhdG9yIHNheXMgaGk=", "Collaborator's message reaches the host, stamped with the guest's id");
h.send({ type: "event", body: "aG9zdCByZXBsaWVz" });
ok((await g.next((m) => m.type === "event")).body === "aG9zdCByZXBsaWVz", "host's event reaches the guest");
const members = await call(`/api/rooms/${room}/members`, { method: "GET", token: host.token });
ok(members.status === 200 && members.data.members?.length === 1 && members.data.members[0].role === "collaborator" && members.data.members[0].online, `host's member list: one Collaborator, online (${members.data.members?.[0]?.name})`);

if (process.env.JOIN_LINK_OUT) {
  const inv = await call(`/api/rooms/${room}/invites`, { token: host.token, body: { role: "collaborator" } });
  // The same link the app makes: key and secret in the fragment, then the project's name.
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  writeFileSync(process.env.JOIN_LINK_OUT, `${base}/join/${room}#k=${key}&i=${inv.data.secret}&n=${encodeURIComponent("Yoke")}`, { mode: 0o600, flag: "wx" });
}
ok((await call(`/api/rooms/${room}/members/${red.data.member}`, { method: "DELETE", token: host.token })).status === 204, "host removes the guest");
ok((await call(`/api/rooms/${room}`, { method: "DELETE", token: host.token })).status < 300, "host closes the room");
h.ws.close(); g.ws.close();
console.log("project smoke passed");
