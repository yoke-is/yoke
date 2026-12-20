// Signed-in browser Leave check against the staging relay: a waiting browser member's Leave reaches
// the host, and only the admitted members stay listed. A host shares a disposable project room; a
// Viewer joins and is admitted; a Collaborator joins and waits for Admit. In headless Chromium on
// https://app-staging.yoke.is the Collaborator opens its socket (hello admitted:false) and sends the
// web client's own Leave request (POST /api/rooms/<room>/leave, Bearer, keepalive, as notifyLeave in
// src/web/tauri.ts). The CORS preflight must answer 204 and the POST 2xx with
// access-control-allow-origin for the app's origin; the host socket must get member left:true for
// the Collaborator; GET /members must list only the Viewer, admitted and online.
//
// 1. Sign in three Clerk test-mode addresses (name+clerk_test@domain, code 424242) with
//    scripts/clerk-sign-in-e2e.mjs in `app` mode, each into a new token file. Read the Clerk key
//    once for all three: one `op run` (maintainers: `yoke-op run`) around the three sign-ins, with
//    the reference written by item id, never by title. From the repo root:
//      CLERK_SECRET_KEY=op://Yoke/<item id>/CLERK_SECRET_KEY yoke-op run -- sh -c '
//        for who in host viewer collab; do
//          YOKE_TOKEN_OUT=/tmp/leave-$who.json node scripts/clerk-sign-in-e2e.mjs app \
//            "you-$who+clerk_test@example.com" "/tmp/leave-profile-$who" "/tmp/leave-shot-$who" || exit
//        done'
//    with YOKE_CLERK_ISSUER and YOKE_CLERK_CLIENT_ID set for the staging relay's development instance.
// 2. Before the tokens' "exp":
//      node relay/scripts/leave-smoke.mjs /tmp/leave-host.json /tmp/leave-viewer.json /tmp/leave-collab.json [shot.png]
// 3. Delete the three token files and browser profiles.
//
// YOKE_RELAY defaults to staging; anything but staging or a local relay is refused. The page is
// always app-staging, an origin the relay's CORS allows, so the browser steps need the staging relay:
// a local one (127.0.0.1) serves the stand-in relay of scripts/leave-smoke.test.ts. Needs Node 22+
// (its global WebSocket). Prints no tokens. The room is deleted even
// when a check fails. A 429 stops the run as THROTTLED. Exit: 0 pass, 1 a check failed or the run broke.
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";

const base = (process.env.YOKE_RELAY ?? "https://relay-staging.yoke.is").replace(/\/$/, "");
const relay = new URL(base);
if (!(relay.origin === "https://relay-staging.yoke.is" || (relay.protocol === "http:" && relay.hostname === "127.0.0.1")))
  throw new Error(`refusing relay ${relay.origin}: staging or 127.0.0.1 only`);
if (typeof WebSocket !== "function") throw new Error("this Node has no global WebSocket: run it with Node 22 or later");
const app = "https://app-staging.yoke.is";
const [hostFile, viewerFile, collabFile, shot] = process.argv.slice(2);
if (!hostFile || !viewerFile || !collabFile)
  throw new Error("usage: node relay/scripts/leave-smoke.mjs <host token file> <viewer token file> <collaborator token file> [screenshot.png]");
const [host, viewer, collab] = [hostFile, viewerFile, collabFile].map((f) => JSON.parse(readFileSync(f, "utf8")));
// The run takes well under a minute; a token that expires partway would fail it with a 401.
for (const [who, t] of [["host", host], ["viewer", viewer], ["collaborator", collab]])
  if (!(t.exp * 1000 > Date.now() + 120_000)) throw new Error(`the ${who} token expires within 2 minutes (or has no exp): sign in again`);

const ok = (c, what) => { if (!c) throw new Error(`FAIL: ${what}`); console.log(`ok   ${what}`); };
async function call(path, { method = "POST", token, body } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
  // The relay limits room creation per address and per person: back-to-back runs can hit it, which
  // says nothing about Leave.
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
  const next = (pred) => new Promise((resolve, reject) => {
    const i = inbox.findIndex(pred);
    if (i >= 0) return resolve(inbox.splice(i, 1)[0]);
    const waiter = { pred, resolve: (m) => (clearTimeout(t), resolve(m)) };
    const t = setTimeout(() => (waiters.splice(waiters.indexOf(waiter), 1), reject(new Error("timed out waiting for a frame"))), 10_000);
    waiters.push(waiter);
  });
  // A socket that never opens fails the run, so the room is still deleted.
  const open = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("the socket didn't open in 10 s")), 10_000);
    ws.addEventListener("open", () => (clearTimeout(t), resolve()));
    ws.addEventListener("error", () => (clearTimeout(t), reject(new Error("the socket failed to open"))));
  });
  // A socket nobody waits on yet must not end the process before the room is deleted.
  open.catch(() => {});
  return { ws, next, auth: async () => { await open; ws.send(JSON.stringify({ type: "auth", token })); return next((m) => m.type === "hello"); } };
}
const describe = (members) => members.map((m) => `${m.role}:${m.admitted ? "admitted" : "waiting"}:${m.online ? "online" : "offline"}`).join(", ");

let room, h, v, browser;
try {
  const created = await call("/api/rooms", { token: host.token, body: { org: host.org, kind: "project", guest_scope: "project" } });
  // Kept before any check, so a failed one still deletes the room.
  room = created.data?.room;
  ok(created.status === 201 && room, `host shares a disposable project room (${created.status})`);
  const vi = await call(`/api/rooms/${room}/invites`, { token: host.token, body: { role: "viewer" } });
  const vr = await call(`/api/rooms/${room}/redeem`, { token: viewer.token, body: { invite: vi.data?.secret } });
  ok(vr.status === 201 && vr.data?.role === "viewer", "the Viewer redeems its invite");
  ok((await call(`/api/rooms/${room}/members/${vr.data.member}/admit`, { token: host.token })).status === 204, "host admits the Viewer");
  const ci = await call(`/api/rooms/${room}/invites`, { token: host.token, body: { role: "collaborator" } });
  const cr = await call(`/api/rooms/${room}/redeem`, { token: collab.token, body: { invite: ci.data?.secret } });
  ok(cr.status === 201 && cr.data?.role === "collaborator" && cr.data.admitted === false, "the Collaborator redeems its invite and waits for Admit");
  h = socket(room, host.token);
  v = socket(room, viewer.token);
  ok((await h.auth()).role === "host", "host socket authenticates as host");
  ok((await v.auth()).admitted === true, "Viewer socket: admitted");
  const before = await call(`/api/rooms/${room}/members`, { method: "GET", token: host.token });
  const listed = before.data?.members ?? [];
  ok(before.status === 200 && listed.length === 2 && listed.some((m) => m.id === cr.data.member && !m.admitted), `before Leave the host lists the Viewer and the waiting Collaborator (${describe(listed)})`);

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const leaveUrl = `${base}/api/rooms/${room}/leave`;
  const posts = [];
  page.on("response", (r) => { if (r.url() === leaveUrl && r.request().method() === "POST") posts.push({ status: r.status(), origin: r.headers()["access-control-allow-origin"] ?? null }); });
  // Playwright doesn't report CORS preflights as page responses; the DevTools network events do.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  const preflights = [];
  cdp.on("Network.responseReceived", (e) => { if (e.type === "Preflight" && e.response.url === leaveUrl) preflights.push(e.response.status); });
  await page.goto(app);
  ok(new URL(page.url()).origin === app, `the Chromium page is on ${app}`);

  const waiting = await page.evaluate(({ base, room, token }) => new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/rooms/${room}/ws`);
    window.__leaveSocket = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token }));
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "hello") resolve({ admitted: m.admitted }); };
    ws.onerror = () => resolve({ error: "socket error" });
    setTimeout(() => resolve({ error: "no hello in 10 s" }), 10_000);
  }), { base, room, token: collab.token });
  ok(waiting.admitted === false, `the Collaborator's browser socket gets hello admitted:false (${waiting.error ?? `admitted:${waiting.admitted}`})`);

  const leftFrame = h.next((m) => m.type === "member" && m.member === cr.data.member && m.left === true).catch((e) => e);
  // The web client's own request, from a page on the app's origin.
  const leave = await page.evaluate(async ({ url, token }) => {
    try {
      const r = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}` }, keepalive: true });
      return { status: r.status };
    } catch (e) {
      return { error: String(e) };
    }
  }, { url: leaveUrl, token: collab.token });
  ok(leave.status >= 200 && leave.status < 300, `the page reads its Leave POST's answer (${leave.error ?? leave.status})`);
  // The DevTools events can arrive just after fetch resolves.
  for (let i = 0; i < 20 && (!preflights.length || !posts.length); i++) await page.waitForTimeout(100);
  ok(preflights.length > 0 && preflights.every((s) => s === 204), `the CORS preflight answers 204 (${JSON.stringify(preflights)})`);
  ok(posts.length > 0 && posts.every((p) => p.status >= 200 && p.status < 300 && p.origin === app), `the POST answers 2xx with access-control-allow-origin ${app} (${JSON.stringify(posts)})`);
  const frame = await leftFrame;
  ok(frame?.left === true, `the host socket gets member left:true for the Collaborator${frame instanceof Error ? ` (${frame.message})` : ""}`);
  const after = await call(`/api/rooms/${room}/members`, { method: "GET", token: host.token });
  const left = after.data?.members ?? [];
  ok(after.status === 200 && left.length === 1 && left[0].id === vr.data.member && left[0].role === "viewer" && left[0].admitted && left[0].online,
    `GET /members lists only the Viewer, admitted and online (${after.status}: ${describe(left)})`);
  if (shot) await page.screenshot({ path: shot });
  console.log("leave smoke passed");
} finally {
  h?.ws.close();
  v?.ws.close();
  await browser?.close().catch(() => {});
  // A failed check leaves nothing behind on the shared staging relay.
  if (room) {
    const del = await call(`/api/rooms/${room}`, { method: "DELETE", token: host.token }).catch((e) => ({ status: e.message }));
    const gone = typeof del.status === "number" && del.status < 300;
    console.log(`${gone ? "ok  " : "FAIL"} disposable room deleted (${del.status})`);
    if (!gone) process.exitCode = 1;
  }
}
