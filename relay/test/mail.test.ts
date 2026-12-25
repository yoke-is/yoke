import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { SignJWT, importPKCS8 } from "jose";
import { describe, expect, it } from "vitest";
import { MAILBOX_MAX, MAIL_BODY_MAX, MAIL_MS, SENDER_MAX, SEND_PER_MIN, authMessage, enrollMessage, type Mailbox } from "../src/mail";

const BASE = "https://relay.test";
type Msg = Record<string, any>;

const b64 = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const signingKey = importPKCS8(env.TEST_JWT_PRIVATE, "RS256");
async function token(user: string): Promise<string> {
  return new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(user)
    .setIssuer(env.CLERK_ISSUER)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(await signingKey);
}

let n = 0;
const ulid = () => `01J${String(++n).padStart(23, "0")}`;

const sign = async (key: CryptoKey, text: string) => b64(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(text)));

async function call(path: string, tok: string, method = "POST", body?: unknown) {
  return SELF.fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

interface Mac { id: string; user: string; tok: string; key: CryptoKey; sign_pub: string; box_pub: string }

async function enroll(user = `user_m${++n}`, name = "Studio iMac"): Promise<Mac> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const sign_pub = b64(await crypto.subtle.exportKey("raw", kp.publicKey) as ArrayBuffer);
  const box_pub = b64(crypto.getRandomValues(new Uint8Array(32)));
  const tok = await token(user);
  const sig = await sign(kp.privateKey, enrollMessage(user, sign_pub, box_pub));
  const res = await call("/api/mail/macs", tok, "POST", { name, sign_pub, box_pub, sig });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as Msg;
  return { id, user, tok, key: kp.privateKey, sign_pub, box_pub };
}

interface Client { next(ms?: number): Promise<Msg>; quiet(ms?: number): Promise<void>; closed: Promise<number>; send(m: Msg): void }

async function connect(mac: string): Promise<Client & { nonce: string }> {
  const res = await SELF.fetch(`${BASE}/api/mail/macs/${mac}/ws`, { headers: { upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const inbox: Msg[] = [];
  ws.addEventListener("message", (e) => inbox.push(JSON.parse(e.data as string)));
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  const next = async (ms = 2000) => {
    for (const end = Date.now() + ms; !inbox.length; await new Promise((r) => setTimeout(r, 10))) {
      if (Date.now() > end) throw new Error("no message");
    }
    return inbox.shift()!;
  };
  const quiet = async (ms = 150) => {
    await new Promise((r) => setTimeout(r, ms));
    expect(inbox).toEqual([]);
  };
  const c = { next, quiet, closed, send: (m: Msg) => ws.send(JSON.stringify(m)) };
  const challenge = await next();
  expect(challenge.type).toBe("challenge");
  return { ...c, nonce: challenge.nonce };
}

async function open(m: Mac): Promise<Client> {
  const c = await connect(m.id);
  c.send({ type: "auth", token: m.tok, sig: await sign(m.key, authMessage(m.id, c.nonce)) });
  expect(await c.next()).toEqual({ v: 1, type: "hello", mac: m.id });
  return c;
}

async function send(c: Client, to: string, id = ulid(), body = `${id}.m1.c2VhbGVk`): Promise<Msg> {
  c.send({ type: "mail", to, id, body });
  return c.next();
}

const box = (id: string) => env.MAILBOX.get(env.MAILBOX.idFromName(id));

/** Puts `count` unacked rows from `peer` straight into a mailbox, to reach a limit without the send rate. */
async function fill(id: string, peer: string, count: number) {
  await runInDurableObject(box(id), (_: Mailbox, state) => {
    for (let i = 0; i < count; i++) {
      state.storage.sql.exec("INSERT INTO mail (type, id, peer, owner, ts, body) VALUES ('mail', ?, ?, 'user_x', ?, 'x')", `F${i}`, peer, Date.now());
    }
  });
}

describe("enrolling a Mac", () => {
  it("needs the owner's token and a signature by the Mac's key; re-enrolling the same key is idempotent", async () => {
    const m = await enroll();
    expect(m.id).toMatch(/^[0-9a-f]{32}$/);
    const other = await token("user_someone_else");
    const sig = await sign(m.key, enrollMessage(m.user, m.sign_pub, m.box_pub));
    // The signature names its owner, so it can't enroll the key under another person.
    expect((await call("/api/mail/macs", other, "POST", { name: "x", sign_pub: m.sign_pub, box_pub: m.box_pub, sig })).status).toBe(400);
    const again = await call("/api/mail/macs", m.tok, "POST", { name: "x", sign_pub: m.sign_pub, box_pub: m.box_pub, sig });
    expect(await again.json()).toEqual({ id: m.id });
    const list = (await (await call("/api/mail/macs", m.tok, "GET")).json()) as Msg;
    expect(list.macs.map((x: Msg) => [x.id, x.name, x.revoked])).toEqual([[m.id, "Studio iMac", null]]);
    expect((await SELF.fetch(`${BASE}/api/mail/macs`)).status).toBe(401);
  });
});

describe("a mailbox socket", () => {
  it("refuses a valid token without the Mac's signature, a signature by another key, and another owner's token", async () => {
    const m = await enroll();
    const stranger = await enroll();
    for (const auth of [
      async () => ({ type: "auth", token: m.tok }),
      async (nonce: string) => ({ type: "auth", token: m.tok, sig: await sign(stranger.key, authMessage(m.id, nonce)) }),
      async (nonce: string) => ({ type: "auth", token: stranger.tok, sig: await sign(m.key, authMessage(m.id, nonce)) }),
    ]) {
      const c = await connect(m.id);
      c.send(await auth(c.nonce));
      expect(await c.closed).toBe(4001);
    }
    // A Mac that was never enrolled has no mailbox to open.
    expect((await SELF.fetch(`${BASE}/api/mail/macs/${"0".repeat(32)}/ws`, { headers: { upgrade: "websocket" } })).status).toBe(404);
  });
});

it("takes a sign-in of up to 16 KB on a mailbox socket, and closes on a longer one", async () => {
  const m = await enroll();
  const auth = async (nonce: string, length: number) => {
    const a = { type: "auth", token: m.tok, sig: await sign(m.key, authMessage(m.id, nonce)), pad: "" };
    return { ...a, pad: "x".repeat(length - JSON.stringify(a).length) };
  };
  const fits = await connect(m.id);
  fits.send(await auth(fits.nonce, 16_384));
  expect(await fits.next()).toEqual({ v: 1, type: "hello", mac: m.id });
  const long = await connect(m.id);
  long.send(await auth(long.nonce, 16_385));
  expect(await long.closed).toBe(1009);
  // Signed in, a frame may be longer.
  const id = ulid();
  expect(await send(fits, "0".repeat(32), id, "x".repeat(20_000))).toMatchObject({ id });
});

describe("a slow client", () => {
  it("gets in when it signs a moment after the challenge, as a loaded Mac or test runner does", async () => {
    const m = await enroll();
    const c = await connect(m.id);
    await new Promise((r) => setTimeout(r, 500));
    c.send({ type: "auth", token: m.tok, sig: await sign(m.key, authMessage(m.id, c.nonce)) });
    expect(await c.next()).toEqual({ v: 1, type: "hello", mac: m.id });
  });
});

describe("mail between one owner's Macs", () => {
  it("waits for an offline Mac, arrives in order, and is gone once acked", async () => {
    const a = await enroll();
    const b = await enroll(a.user);
    const ca = await open(a);
    const ids = [ulid(), ulid(), ulid()];
    for (const id of ids) expect(await send(ca, b.id, id)).toEqual({ v: 1, type: "sent", id, to: b.id });
    const cb = await open(b);
    const got = [await cb.next(), await cb.next(), await cb.next()];
    expect(got.map((g) => g.id)).toEqual(ids);
    expect(got.every((g) => g.from === a.id && g.owner === a.user)).toBe(true);
    expect(got.map((g) => g.seq)).toEqual([...got.map((g) => g.seq)].sort((x, y) => x - y));
    cb.send({ type: "ack", seqs: got.map((g) => g.seq) });
    await cb.quiet();
    // Live delivery to a connected Mac, then nothing left to replay.
    const live = ulid();
    await send(ca, b.id, live);
    expect((await cb.next()).id).toBe(live);
    const bodies = await runInDurableObject(box(b.id), (_: Mailbox, s) =>
      s.storage.sql.exec<{ id: string; body: string | null }>("SELECT id, body FROM mail WHERE acked = 1").toArray(),
    );
    expect(bodies).toEqual(ids.map((id) => ({ id, body: null })));
    const again = await open(b);
    expect((await again.next()).id).toBe(live);
    await again.quiet();
  });

  it("takes a resend of the same id without delivering it twice, even after it was acked", async () => {
    const a = await enroll();
    const b = await enroll(a.user);
    const ca = await open(a);
    const cb = await open(b);
    const id = ulid();
    expect((await send(ca, b.id, id)).type).toBe("sent");
    const first = await cb.next();
    expect((await send(ca, b.id, id)).type).toBe("sent");
    await cb.quiet();
    cb.send({ type: "ack", seqs: [first.seq] });
    expect((await send(ca, b.id, id)).type).toBe("sent");
    await cb.quiet();
    // A resend is recognised before the limits, so a sender at its share can still retry.
    await fill(b.id, a.id, SENDER_MAX);
    expect((await send(ca, b.id, id)).type).toBe("sent");
  });
});

describe("another owner's Mac", () => {
  it("is refused without a grant, reachable while granted, and refused again once the grant is withdrawn", async () => {
    const a = await enroll();
    const b = await enroll();
    const ca = await open(a);
    expect(await send(ca, b.id)).toMatchObject({ type: "error", error: "not_allowed" });
    expect((await call(`/api/mail/macs/${b.id}`, a.tok, "GET")).status).toBe(404);
    expect((await call("/api/mail/grants", b.tok, "POST", { grantee: a.user, days: 7 })).status).toBe(201);
    expect(await (await call(`/api/mail/macs/${b.id}`, a.tok, "GET")).json()).toMatchObject({ id: b.id, owner: b.user, box_pub: b.box_pub });
    expect((await send(ca, b.id)).type).toBe("sent");
    expect((await call(`/api/mail/grants/${a.user}`, b.tok, "DELETE")).status).toBe(204);
    expect(await send(ca, b.id)).toMatchObject({ type: "error", error: "not_allowed" });
  });
});

describe("limits", () => {
  it("refuses an oversized body, a full mailbox, a sender over its share, and a burst over the rate", async () => {
    const a = await enroll();
    const b = await enroll(a.user);
    const c = await enroll(a.user);
    const ca = await open(a);
    expect(await send(ca, b.id, ulid(), "x".repeat(MAIL_BODY_MAX + 1))).toMatchObject({ error: "bad_body" });
    await fill(b.id, a.id, SENDER_MAX);
    expect(await send(ca, b.id)).toMatchObject({ error: "sender_full" });
    await fill(c.id, "f".repeat(32), MAILBOX_MAX);
    expect(await send(ca, c.id)).toMatchObject({ error: "mailbox_full" });
    const d = await enroll(a.user);
    // Two sends above counted (the refused body did not); this fills the minute.
    for (let i = 2; i < SEND_PER_MIN; i++) expect((await send(ca, d.id)).type).toBe("sent");
    expect(await send(ca, d.id)).toMatchObject({ error: "rate_limited" });
  });
});

describe("expiry", () => {
  it("drops mail nobody acked within the window and tells the sender which mail, to which Mac", async () => {
    const a = await enroll();
    const b = await enroll(a.user);
    const ca = await open(a);
    const id = ulid();
    await send(ca, b.id, id);
    await runInDurableObject(box(b.id), (_: Mailbox, s) => {
      s.storage.sql.exec("UPDATE mail SET ts = ?", Date.now() - MAIL_MS - 1);
    });
    expect(await runDurableObjectAlarm(box(b.id))).toBe(true);
    const notice = await ca.next();
    expect(notice).toMatchObject({ type: "expired", id, to: b.id });
    const cb = await open(b);
    await cb.quiet();
    // The notice waits like mail until the sender acks it.
    const again = await open(a);
    expect(await again.next()).toMatchObject({ type: "expired", id });
  });
});

describe("removing a Mac", () => {
  it("closes its socket, wipes its mailbox, refuses mail to it, and keeps its key from enrolling again", async () => {
    const a = await enroll();
    const b = await enroll(a.user);
    const ca = await open(a);
    await send(ca, b.id);
    const cb = await open(b);
    await cb.next();
    expect((await call(`/api/mail/macs/${b.id}`, a.tok, "DELETE")).status).toBe(204);
    expect(await cb.closed).toBe(4003);
    const left = await runInDurableObject(box(b.id), (_: Mailbox, s) => ({
      tables: s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('meta', 'mail', 'sent')").toArray(),
      meta: s.storage.sql.exec("SELECT k FROM meta").toArray(),
    }));
    expect(left).toEqual({ tables: [{ name: "meta" }], meta: [{ k: "revoked" }] });
    expect(await send(ca, b.id)).toMatchObject({ error: "no_mac" });
    expect((await call(`/api/mail/macs/${b.id}`, a.tok, "DELETE")).status).toBe(404);
    const sig = await sign(b.key, enrollMessage(a.user, b.sign_pub, b.box_pub));
    const back = await call("/api/mail/macs", a.tok, "POST", { name: "x", sign_pub: b.sign_pub, box_pub: b.box_pub, sig });
    expect([back.status, await back.json()]).toEqual([409, { error: "mac_revoked" }]);
    const list = (await (await call("/api/mail/macs", a.tok, "GET")).json()) as Msg;
    expect(list.macs.find((x: Msg) => x.id === b.id).revoked).toBeGreaterThan(0);
    // Another owner can't remove someone else's Mac.
    const stranger = await enroll();
    expect((await call(`/api/mail/macs/${a.id}`, stranger.tok, "DELETE")).status).toBe(404);
  });
});

describe("a removed Mac that reconnects later", () => {
  it("is told it was removed with 4003, not given a 404 it would retry", async () => {
    const a = await enroll();
    const b = await enroll(a.user);
    expect((await call(`/api/mail/macs/${b.id}`, a.tok, "DELETE")).status).toBe(204);
    const res = await SELF.fetch(`${BASE}/api/mail/macs/${b.id}/ws`, { headers: { upgrade: "websocket" } });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
    ws.accept();
    expect(await closed).toBe(4003);
    // Nothing was stored by answering it, and a Mac never enrolled still gets a 404.
    const meta = await runInDurableObject(box(b.id), (_: Mailbox, s) => s.storage.sql.exec("SELECT k FROM meta").toArray());
    expect(meta).toEqual([{ k: "revoked" }]);
    const never = "0".repeat(32);
    expect((await SELF.fetch(`${BASE}/api/mail/macs/${never}/ws`, { headers: { upgrade: "websocket" } })).status).toBe(404);
  });
});

describe("a removed Mac's key", () => {
  it("can't enroll again under another owner, so its old owner's Macs can't reach whoever holds it", async () => {
    const a = await enroll();
    const b = await enroll(a.user);
    const ca = await open(a);
    expect((await call(`/api/mail/macs/${b.id}`, a.tok, "DELETE")).status).toBe(204);
    const thief = await token(`user_thief${++n}`);
    const thiefUser = `user_thief${n}`;
    const sig = await sign(b.key, enrollMessage(thiefUser, b.sign_pub, b.box_pub));
    const res = await call("/api/mail/macs", thief, "POST", { name: "x", sign_pub: b.sign_pub, box_pub: b.box_pub, sig });
    expect(res.status).toBe(409);
    await call("/api/mail/grants", thief, "POST", { grantee: a.user });
    expect(await send(ca, b.id)).toMatchObject({ type: "error", error: "no_mac" });
  });
});

describe("looking up another owner's Mac", () => {
  it("works in both directions of a grant, so the grantor can check its grantee's signatures, and never for an unrelated owner", async () => {
    const a = await enroll();
    const b = await enroll();
    const c = await enroll();
    expect((await call(`/api/mail/macs/${b.id}`, a.tok, "GET")).status).toBe(404);
    expect((await call("/api/mail/grants", a.tok, "POST", { grantee: b.user })).status).toBe(201);
    expect(await (await call(`/api/mail/macs/${b.id}`, a.tok, "GET")).json()).toMatchObject({ id: b.id, owner: b.user, sign_pub: b.sign_pub });
    expect(await (await call(`/api/mail/macs/${a.id}`, b.tok, "GET")).json()).toMatchObject({ id: a.id, owner: a.user, sign_pub: a.sign_pub });
    for (const id of [a.id, b.id]) expect((await call(`/api/mail/macs/${id}`, c.tok, "GET")).status).toBe(404);
  });
});

describe("a woken mailbox", () => {
  it("reads its meta without scanning the schema", async () => {
    const b = await enroll();
    await fill(b.id, "peer_full", MAILBOX_MAX);
    await runInDurableObject(box(b.id), (_: Mailbox, state) => {
      // Many tables in the store make a schema scan cost a row each.
      for (let i = 0; i < 40; i++) state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS pad_${i} (x INTEGER)`);
      let read = 0;
      const real = state.storage.sql;
      const sql = {
        exec<T extends Record<string, SqlStorageValue>>(query: string, ...params: unknown[]) {
          const cursor = real.exec<T>(query, ...params);
          const rows = cursor.toArray();
          read += cursor.rowsRead;
          return Object.assign(rows[Symbol.iterator](), { toArray: () => rows, one: () => rows[0], rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten }) as unknown as SqlStorageCursor<T>;
        },
      };
      Object.defineProperty(state.storage, "sql", { value: sql, configurable: true });
      try {
        // A wake from hibernation builds the object again; each call then reads its meta.
        const woken = new (_.constructor as new (s: DurableObjectState, e: unknown) => Mailbox)(state, env);
        const meta = (k: string) => (woken as unknown as { meta(k: string): string | undefined }).meta(k);
        for (let i = 0; i < 5; i++) expect(meta("owner")).toBe(b.user);
      } finally {
        delete (state.storage as { sql?: unknown }).sql;
      }
      expect(read).toBeLessThan(20);
    });
  });

  it("still reads nothing, and makes no storage, for a Mac that was never enrolled", async () => {
    const id = `never_${ulid()}`;
    await runInDurableObject(box(id), async (mb: Mailbox, state) => {
      expect(await mb.owner()).toBeNull();
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray()).toEqual([]);
    });
  });
});
