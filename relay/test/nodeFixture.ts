// A Mac's node for the tests: its key, paired the way the Mac app does it, and its control connection.
import { SELF, runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import { BASE, call, type Msg, type Someone } from "./projectFixture";
import { connecting, pairing } from "../src/nodes";

// To hold a mocked Durable Object method until the test says go, make the promise in the test and await
// it in the mock. One made inside the mock and settled from the test resumes outside its object: its
// next read fails with "Cannot perform I/O on behalf of a different Durable Object", or its caller
// never hears back. Settle that kind inside `runInDurableObject` on the same object, not another.

const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A node's key pair, as a Mac's Keychain would hold it. */
export async function nodeKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const key = b64url((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => b64url(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(message)));
  return { key, sign };
}
export type Key = Awaited<ReturnType<typeof nodeKey>>;

/** How long a connection has to sign in here (AUTH_TIMEOUT_MS in vitest.config.ts). */
export const SIGN_IN_MS = 1500;

/** What an object has stored: its tables, and its alarm if one is set. */
export const kept = (stub: DurableObjectStub) => runInDurableObject(stub, async (_, state) => ({
  tables: state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").toArray().map((t) => t.name),
  alarm: await state.storage.getAlarm(),
}));

/** Holds every signature check until `release`. `asked` settles once one is waiting. */
export function holdVerify() {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const real = crypto.subtle.verify.bind(crypto.subtle);
  const spy = vi.spyOn(crypto.subtle, "verify").mockImplementation(async (...args: Parameters<SubtleCrypto["verify"]>) => {
    const ok = await real(...args);
    if ((args[0] as { name?: string }).name === "Ed25519") await gate;
    return ok;
  });
  const asked = () => vi.waitFor(() => expect(spy.mock.calls.some(([a]) => (a as { name?: string }).name === "Ed25519")).toBe(true), { timeout: 3000, interval: 5 });
  return { asked, release: () => { release(); spy.mockRestore(); } };
}

let macs = 0, ips = 0;
/** A socket from its own address: connecting is limited per address. */
export const upgrade = () => ({ upgrade: "websocket", "cf-connecting-ip": `203.0.113.${++ips % 250}` });
export const machine = () => `mac-${String(++macs).padStart(12, "0")}`;

/** Pairs `k` as `who`, the way the Mac app does: a challenge, then the node's signature over it. */
export async function pair(who: Someone, k: Key, mac = machine(), signAs = who.user) {
  const { body: { nonce } } = await call(who, "POST", "/api/nodes/challenge");
  return call(who, "POST", "/api/nodes", { key: k.key, machine: mac, name: "Ana's MacBook", nonce, sig: await k.sign(pairing(signAs, nonce, mac, k.key)) });
}

/** A node's control connection, signed in with `k` as node `node` of `user`, dialed as `server`.
 *  `length` pads the sign-in to that many characters. */
export async function connect(user: string, node: string, k: Key, signAs = user, server = BASE, length = 0) {
  const res = await SELF.fetch(`${BASE}/api/nodes/connect?user=${user}`, { headers: upgrade() });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const got: Msg[] = [];
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  ws.addEventListener("message", (e) => void got.push(JSON.parse(e.data as string)));
  /** The first message of `type` that `is` accepts. */
  const until = (type: string, is: (m: Msg) => boolean = () => true) => vi.waitFor(() => {
    const m = got.find((m) => m.type === type && is(m));
    if (!m) throw new Error(`no ${type} among ${JSON.stringify(got)}`);
    return m;
  }, { timeout: 3000, interval: 10 });
  const { nonce } = await until("challenge");
  const auth = JSON.stringify({ type: "auth", node, sig: await k.sign(connecting(server, signAs, node, nonce)) });
  ws.send(auth.padEnd(length));
  return { ws, got, closed, until, send: (m: Msg) => ws.send(JSON.stringify(m)) };
}

