// Multiplayer check against the staging relay with two real Clerk test-mode accounts on different
// teams: a host shares a project room (guest_scope=project), a guest joins it as Viewer (its sends
// are refused), is moved up to Collaborator on its open socket, and frames pass both ways. Then, in a
// fresh room, a reusable Collaborator link lets the guest in at once, without Admit.
//
// 1. Sign in two Clerk test-mode addresses (name+clerk_test@domain, code 424242), each on its own
//    team, with scripts/clerk-sign-in-e2e.mjs in `app` mode and YOKE_TOKEN_OUT=<new file>:
//      YOKE_TOKEN_OUT=/tmp/host.json  node scripts/clerk-sign-in-e2e.mjs app host+clerk_test@… …
//      YOKE_TOKEN_OUT=/tmp/guest.json node scripts/clerk-sign-in-e2e.mjs app guest+clerk_test@… …
// 2. Before the tokens' "exp": node relay/scripts/project-smoke.mjs /tmp/host.json /tmp/guest.json
// 3. Delete both token files.
//
// YOKE_RELAY defaults to staging; anything but staging or a local relay is refused. Prints no
// tokens. A failed check still closes the sockets and the room. A 429 stops the run as THROTTLED.
import { readFileSync } from "node:fs";
const base = (process.env.YOKE_RELAY ?? "https://relay-staging.yoke.is").replace(/\/$/, "");
const relay = new URL(base);
if (!(relay.origin === "https://relay-staging.yoke.is" || (relay.protocol === "http:" && relay.hostname === "127.0.0.1")))
  throw new Error(`refusing relay ${relay.origin}: staging or 127.0.0.1 only`);
const [hostFile, guestFile] = process.argv.slice(2);
if (!hostFile || !guestFile) throw new Error("usage: node relay/scripts/project-smoke.mjs <host token file> <guest token file>");
const host = JSON.parse(readFileSync(hostFile, "utf8"));
const guest = JSON.parse(readFileSync(guestFile, "utf8"));
// The run takes well under a minute; a token that expires partway would fail it with a 401.
for (const [who, t] of [["host", host], ["guest", guest]])
  if (!(t.exp * 1000 > Date.now() + 120_000)) throw new Error(`the ${who} token expires within 2 minutes (or has no exp): sign in again`);
const ok = (c, what) => { if (!c) throw new Error(`FAIL: ${what}`); console.log(`ok   ${what}`); };
async function call(path, { method = "POST", token, body } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  // The relay limits room creation per address and per person (about 10 a minute), and each run
  // creates three, so back-to-back runs hit it: that says nothing about the check that was asked.
  if (res.status === 429) throw new Error(`THROTTLED: the relay rate-limited ${method} ${path} (429): wait a minute and run again`);
  return { status: res.status, data: await res.json().catch(() => null) };
}
function socket(room, token) {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/rooms/${room}/ws`);
  // Frames no waiter wants are kept for a later next(), in order.
  const inbox = [], waiters = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    const w = waiters.findIndex((x) => x.pred(m));
    if (w >= 0) waiters.splice(w, 1)[0].resolve(m);
    else inbox.push(m);
  };
  const next = (pred = () => true) => new Promise((resolve, reject) => {
    const i = inbox.findIndex(pred);
    if (i >= 0) return resolve(inbox.splice(i, 1)[0]);
    const waiter = { pred, resolve: (m) => (clearTimeout(t), resolve(m)) };
    const t = setTimeout(() => (waiters.splice(waiters.indexOf(waiter), 1), reject(new Error("timed out waiting for a frame"))), 8000);
    waiters.push(waiter);
  });
  const open = new Promise((r) => ws.addEventListener("open", r));
  return { ws, next, send: (m) => ws.send(JSON.stringify(m)), auth: async () => { await open; ws.send(JSON.stringify({ type: "auth", token })); return next((m) => m.type === "hello"); } };
}

ok(host.org !== guest.org, "host and guest are on different teams");
let room, h, g;
try {
const created = await call("/api/rooms", { token: host.token, body: { org: host.org, kind: "project", guest_scope: "project" } });
// Kept before any check, so a failed one still deletes the room.
room = created.data?.room;
ok(created.status === 201 && created.data?.guest_scope === "project", "host shares a project room (guest_scope=project)");
ok((await call("/api/rooms", { token: guest.token, body: { org: host.org } })).status === 403, "guest can't create rooms in the host's team");

const viewerInv = await call(`/api/rooms/${room}/invites`, { token: host.token, body: { role: "viewer" } });
ok(viewerInv.status === 201 && viewerInv.data.role === "viewer", "host makes a Viewer invite");
const red = await call(`/api/rooms/${room}/redeem`, { token: guest.token, body: { invite: viewerInv.data.secret } });
ok(red.status === 201 && red.data.role === "viewer" && red.data.member.startsWith("user_"), "guest from another team redeems it as Viewer");
ok((await call(`/api/rooms/${room}/redeem`, { token: guest.token, body: { invite: viewerInv.data.secret } })).status === 403, "the link works once");
ok((await call(`/api/rooms/${room}/invites`, { token: guest.token, body: {} })).status === 403, "a Viewer guest can't invite");
ok((await call(`/api/rooms/${room}/members/${red.data.member}/admit`, { token: host.token })).status === 204, "host admits the guest");

h = socket(room, host.token);
g = socket(room, guest.token);
ok((await h.auth()).role === "host", "host socket authenticates as host");
const hello = await g.auth();
ok(hello.role === "guest" && hello.admitted === true && hello.access === "viewer", "guest socket: admitted, access viewer");
g.send({ type: "send", body: "dmlld2VyIHRyaWVz" });
const refused = await g.next((m) => m.type === "error");
ok(refused.error === "viewer", `Viewer's send is refused (error: ${refused.error})`);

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

ok((await call(`/api/rooms/${room}/members/${red.data.member}`, { method: "DELETE", token: host.token })).status === 204, "host removes the guest");
ok((await call(`/api/rooms/${room}`, { method: "DELETE", token: host.token })).status < 300, "host closes the room");
room = null;
h.ws.close();
g.ws.close();

// A reusable Collaborator link, in a fresh room: whoever opens it is in at once, with no Admit.
const fresh = await call("/api/rooms", { token: host.token, body: { org: host.org, kind: "project", guest_scope: "project" } });
room = fresh.data?.room;
ok(fresh.status === 201, "host shares a second project room");
const link = await call(`/api/rooms/${room}/invites`, { token: host.token, body: { role: "collaborator", reusable: true } });
ok(link.status === 201 && link.data.reusable === true && link.data.expires === null, "host makes a reusable Collaborator link");
const joined = await call(`/api/rooms/${room}/redeem`, { token: guest.token, body: { invite: link.data.secret } });
ok(joined.status === 201 && joined.data.role === "collaborator" && joined.data.admitted === true, "guest from another team joins through it, admitted without Admit");
h = socket(room, host.token);
g = socket(room, guest.token);
ok((await h.auth()).role === "host", "host socket authenticates as host");
const linked = await g.auth();
ok(linked.admitted === true && linked.access === "collaborator", "guest socket: admitted, access collaborator");
g.send({ type: "send", body: "cmV1c2FibGUgbGluayBzYXlzIGhp" });
const fromLink = await h.next((m) => m.type === "send");
ok(fromLink.from === joined.data.member && fromLink.body === "cmV1c2FibGUgbGluayBzYXlzIGhp", "the guest's message reaches the host");
ok((await call(`/api/rooms/${room}`, { method: "DELETE", token: host.token })).status < 300, "host closes the second room");
room = null;
console.log("project smoke passed");
} finally {
  h?.ws.close();
  g?.ws.close();
  // A failed check leaves nothing behind on the shared staging relay.
  if (room) await call(`/api/rooms/${room}`, { method: "DELETE", token: host.token }).catch(() => {});
}
