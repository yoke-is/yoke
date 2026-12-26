// Sealed room frame bodies, byte-compatible with src-tauri/src/seal.rs: a body is
// `<message id>.v2.<base64url(nonce ‖ ciphertext)>`, XChaCha20-Poly1305 under the
// 32-byte room key, with the sender role, frame type, room id and message id as
// associated data. The receiver chooses the expected sender; relay labels never do.
// The cipher is @noble/ciphers (MIT; see LICENSES/MIT-noble-ciphers.txt).
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

export type Sender = "host" | "guest" | "remote";

export const UPDATE_REQUIRED = "Update Yoke on every device in this project to use matching message versions.";

const MESSAGES = {
  open: "this message can't be opened with the project's key (wrong key, or changed on the way)",
  version: UPDATE_REQUIRED,
  malformed: "this message isn't a sealed project message",
} as const;

export class SealError extends Error {
  constructor(readonly kind: keyof typeof MESSAGES) {
    super(MESSAGES[kind]);
  }
}

export const validId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

/** Unpadded base64url, as Rust's URL_SAFE_NO_PAD writes it. */
export function encode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Strict like Rust's decoder: no padding, no stray characters, no non-zero trailing bits. */
export function decode(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return encode(bytes) === text ? bytes : null;
}

/** The room key from an invite link's `k=`, or null if it isn't 32 bytes of base64url. */
export function parseKey(text: string): Uint8Array | null {
  const key = decode(text);
  return key?.length === 32 ? key : null;
}

/** The tag the host's app marks a member's agents with (`owner_tag` in src-tauri/src/seal.rs). */
export function ownerTag(key: Uint8Array, room: string, member: string): string {
  return encode(hkdf(sha256, key, undefined, new TextEncoder().encode(`yoke-agent-owner-v1\0${room}\0${member}`), 16));
}

const aad = (sender: Sender, kind: string, room: string, id: string) =>
  new TextEncoder().encode(`yoke-room-v2\0${sender}\0${kind}\0${room}\0${id}`);

export function seal(
  key: Uint8Array, sender: Sender, kind: string, room: string, id: string, plain: Uint8Array,
  nonce: Uint8Array = crypto.getRandomValues(new Uint8Array(24)),
): string {
  if (!validId(id)) throw new Error("message ids are [A-Za-z0-9_-]+");
  if (key.length !== 32) throw new Error("a room key is 32 bytes");
  const ct = xchacha20poly1305(key, nonce, aad(sender, kind, room, id)).encrypt(plain);
  const raw = new Uint8Array(24 + ct.length);
  raw.set(nonce);
  raw.set(ct, 24);
  return `${id}.v2.${encode(raw)}`;
}

/** The message id and plaintext of `body`, sealed by the locally expected `sender`. Throws SealError. */
export function open(key: Uint8Array, sender: Sender, kind: string, room: string, body: string): { id: string; plain: Uint8Array } {
  if (key.length !== 32) throw new Error("a room key is 32 bytes");
  const dot = body.indexOf(".");
  const id = body.slice(0, dot);
  if (dot < 0 || !validId(id)) throw new SealError("malformed");
  const rest = body.slice(dot + 1);
  if (!rest.startsWith("v2.")) throw new SealError("version");
  const raw = decode(rest.slice(3));
  if (!raw || raw.length < 24) throw new SealError("malformed");
  try {
    return { id, plain: xchacha20poly1305(key, raw.subarray(0, 24), aad(sender, kind, room, id)).decrypt(raw.subarray(24)) };
  } catch {
    throw new SealError("open");
  }
}
