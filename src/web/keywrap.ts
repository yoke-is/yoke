// The guest's half of handing over the room key, byte-compatible with src-tauri/src/keywrap.rs.
// A single-use invite link carries a one-time token (`&w=`) in place of the room key. The guest
// makes a one-time X25519 key pair and asks for the key with its public half and an HMAC-SHA256
// under the token; the host's app wraps the key to it (ephemeral X25519, HKDF-SHA256 salted with
// the token and bound to the room, the member and both public keys, then ChaCha20-Poly1305).
// The relay carries both and can read neither. The curve and hashes are @noble/curves and
// @noble/hashes (MIT; see LICENSES/MIT-noble-curves.txt and LICENSES/MIT-noble-hashes.txt).
import { x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { decode, encode, parseKey } from "./seal";

const ASK = "keyask.k1.";
const WRAP = "keywrap.k1.";
/** Longer than any ask or wrap: refused before decoding. */
const BODY_MAX = 512;
const utf8 = (s: string) => new TextEncoder().encode(s);

/** A label, then each part with its length as 4 big-endian bytes before it. */
function framed(label: string, parts: Uint8Array[]): Uint8Array {
  const head = utf8(label);
  const out = new Uint8Array(head.length + parts.reduce((n, p) => n + 4 + p.length, 0));
  out.set(head);
  let at = head.length;
  for (const part of parts) {
    new DataView(out.buffer).setUint32(at, part.length);
    out.set(part, at + 4);
    at += 4 + part.length;
  }
  return out;
}

/** A new one-time secret, base64url, kept with the room until the key comes. */
export const newSecret = () => encode(x25519.utils.randomSecretKey());

const publicOf = (secret: Uint8Array) => x25519.getPublicKey(secret);

/** The body of the guest's ask for the room key, or null if the secret or token doesn't read. */
export function askBody(secret: string, token: string, room: string, member: string): string | null {
  const s = parseKey(secret), t = parseKey(token);
  if (!s || !t) return null;
  const pk = publicOf(s);
  const mac = hmac(sha256, t, framed("yoke keyask v1", [utf8(room), utf8(member), pk]));
  return `${ASK}${encode(pk)}.${encode(mac)}`;
}

export const isKeywrap = (body: string) => body.startsWith(ASK) || body.startsWith(WRAP);

const wrapInfo = (room: string, member: string, epk: Uint8Array, guest: Uint8Array) =>
  framed("yoke keywrap v1", [utf8(room), utf8(member), epk, guest]);

// The derived key is used once, so a fixed nonce is safe.
const cipher = (token: Uint8Array, shared: Uint8Array, info: Uint8Array) =>
  chacha20poly1305(hkdf(sha256, shared, token, info, 32), new Uint8Array(12), info);

/** The room key (base64url) from a wrapped body meant for `member`, or null: not a wrapped key,
 * someone else's, or one that doesn't open with this secret and token. */
export function unwrap(secret: string, token: string, body: string, room: string, member: string): string | null {
  if (body.length > BODY_MAX || !body.startsWith(WRAP)) return null;
  const s = parseKey(secret), t = parseKey(token), raw = decode(body.slice(WRAP.length));
  if (!s || !t || !raw) return null;
  try {
    const w = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as { to?: unknown; epk?: unknown; ct?: unknown };
    if (w.to !== member || typeof w.epk !== "string" || typeof w.ct !== "string") return null;
    const epk = parseKey(w.epk), ct = decode(w.ct);
    if (!epk || !ct) return null;
    // Throws for a low-order key, which would give every party the same shared secret.
    const shared = x25519.getSharedSecret(s, epk);
    const info = wrapInfo(room, member, epk, publicOf(s));
    const key = new TextDecoder("utf-8", { fatal: true }).decode(cipher(t, shared, info).decrypt(ct));
    return parseKey(key) ? key : null;
  } catch {
    return null;
  }
}
