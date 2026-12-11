// End-to-end check against a deployed relay: node scripts/smoke.mjs https://relay-staging.yoke.is
// Creates a room, invites and admits a guest, passes a frame each way, and checks the join page.
// Prints no tokens or secrets.
const base = (process.argv[2] ?? "").replace(/\/$/, "");
if (!base) throw new Error("usage: node scripts/smoke.mjs <relay base URL>");

const ok = (cond, what) => {
  if (!cond) throw new Error(`FAIL: ${what}`);
  console.log(`ok   ${what}`);
};

async function call(path, { method = "POST", token, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
}

function socket(room, token) {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/rooms/${room}/ws`);
  const inbox = [];
  const waiters = [];
  ws.onmessage = (e) => (waiters.length ? waiters.shift()(JSON.parse(e.data)) : inbox.push(JSON.parse(e.data)));
  const next = () =>
    new Promise((resolve, reject) => {
      if (inbox.length) return resolve(inbox.shift());
      const t = setTimeout(() => reject(new Error("timed out waiting for a frame")), 5000);
      waiters.push((m) => (clearTimeout(t), resolve(m)));
    });
  const closed = new Promise((r) => ws.addEventListener("close", (e) => r(e.code)));
  const open = new Promise((r) => ws.addEventListener("open", r));
  return { ws, next, closed, open, send: (m) => ws.send(JSON.stringify(m)), auth: async () => {
    await open;
    ws.send(JSON.stringify({ type: "auth", token }));
    return next();
  } };
}

const created = await call("/api/rooms");
ok(created.status === 201 && /^[0-9a-f]{32}$/.test(created.data.room), "POST /api/rooms creates a room");
const { room, hostToken } = created.data;

const inv = await call(`/api/rooms/${room}/invites`, { token: hostToken });
ok(inv.status === 201, "host creates an invite");
const red = await call(`/api/rooms/${room}/redeem`, { body: { invite: inv.data.secret, name: "Smoke" } });
ok(red.status === 201, "guest redeems the invite");
ok((await call(`/api/rooms/${room}/redeem`, { body: { invite: inv.data.secret, name: "Again" } })).status === 403, "second redeem fails");
ok((await call(`/api/rooms/${room}/invites`, { token: red.data.token })).status === 403, "guest token can't invite");
ok((await call(`/api/rooms/${room}/members/${red.data.member}/admit`, { token: hostToken })).status === 204, "host admits the guest");

const host = socket(room, hostToken);
const guest = socket(room, red.data.token);
ok((await host.auth()).role === "host", "host socket authenticates");
ok((await guest.auth()).admitted === true, "guest socket authenticates, admitted");

const announced = await host.next();
ok(announced.type === "member" && announced.from === "relay" && announced.member === red.data.member && announced.name === "Smoke", "host gets the relay's member frame from the backlog");
guest.send({ type: "send", from: "host", body: "Y2lwaGVydGV4dA==" });
const got = await host.next();
ok(got.type === "send" && got.from === red.data.member && got.seq === 2, "guest send reaches host with relay-stamped from");
host.send({ type: "event", body: "ZXZlbnQ=" });
ok((await guest.next()).seq === 3, "host event reaches guest");

// Time the relay's close frame (readyState CLOSING); Node's close event can wait longer for the TCP teardown.
const idle = socket(room);
await idle.open;
const t0 = Date.now();
while (idle.ws.readyState < 2) await new Promise((r) => setTimeout(r, 20));
const ms = Date.now() - t0;
const code = await idle.closed;
ok(code === 4001 && ms >= 4500 && ms < 7000, `unauthenticated socket closed by the relay after ${ms} ms`);

ok((await call(`/api/rooms/${room}/members/${red.data.member}`, { method: "DELETE", token: hostToken })).status === 204, "host revokes the guest");
ok((await guest.closed) === 4003, "revoked guest's socket is cut");
host.ws.close();

const page = await fetch(`${base}/join/${room}`);
const html = await page.text();
ok(page.status === 200 && html.includes("history.replaceState") && !/posthog|<script[^>]+src/i.test(html), "join page: no analytics, clears its fragment");
ok(/connect-src 'none'/.test(page.headers.get("content-security-policy") ?? ""), "join page CSP blocks network requests");
console.log("smoke passed");
