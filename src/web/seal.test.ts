import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decode, encode, open, ownerTag, parseKey, seal, SealError, type Sender, UPDATE_REQUIRED } from "./seal";

// The same file drives src-tauri/src/seal.rs's `shared_vectors` test, so both sides agree byte for byte.
type Vectors = {
  key: string;
  owner_tag: { room: string; member: string; tag: string }[];
  seal: { sender: Sender; kind: string; room: string; id: string; plain: string; nonce: string; body: string }[];
  refuse: { name: string; sender: Sender; kind: string; room: string; body: string; error: "open" | "version" | "malformed"; key?: string }[];
};
const v = JSON.parse(readFileSync(new URL("../../test-fixtures/seal-vectors.json", import.meta.url), "utf8")) as Vectors;
const key = parseKey(v.key)!;
const utf8 = (s: string) => new TextEncoder().encode(s);

describe("seal vectors shared with Rust", () => {
  it.each(v.owner_tag)("tags $member's agents in $room as the host's app does", (c) => {
    expect(ownerTag(key, c.room, c.member)).toBe(c.tag);
  });

  it.each(v.seal)("seals $kind $id from $sender byte for byte", (c) => {
    expect(seal(key, c.sender, c.kind, c.room, c.id, utf8(c.plain), decode(c.nonce)!)).toBe(c.body);
  });

  it.each(v.seal)("opens $kind $id sealed on the Mac", (c) => {
    const got = open(key, c.sender, c.kind, c.room, c.body);
    expect(got.id).toBe(c.id);
    expect(new TextDecoder().decode(got.plain)).toBe(c.plain);
  });

  it.each(v.refuse)("refuses: $name", (c) => {
    const k = c.key ? parseKey(c.key)! : key;
    let err: unknown;
    try { open(k, c.sender, c.kind, c.room, c.body); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SealError);
    expect((err as SealError).kind).toBe(c.error);
  });
});

describe("seal", () => {
  it("round-trips with a random nonce, never repeating it", () => {
    const a = seal(key, "guest", "send", v.seal[0].room, "g1", utf8("hi"));
    const b = seal(key, "guest", "send", v.seal[0].room, "g1", utf8("hi"));
    expect(a).not.toBe(b);
    expect(new TextDecoder().decode(open(key, "guest", "send", v.seal[0].room, a).plain)).toBe("hi");
  });

  it("refuses to seal under an invalid message id", () => {
    expect(() => seal(key, "guest", "send", v.seal[0].room, "g.1", utf8("x"))).toThrow();
  });

  it("tells a person to update on a version mismatch", () => {
    expect(new SealError("version").message).toBe(UPDATE_REQUIRED);
  });

  it("reads only a 32-byte unpadded base64url key", () => {
    expect(parseKey(encode(new Uint8Array(32)))).toHaveLength(32);
    expect(parseKey(encode(new Uint8Array(31)))).toBeNull();
    expect(parseKey(`${encode(new Uint8Array(32))}=`)).toBeNull();
    expect(parseKey("not a key")).toBeNull();
  });
});

describe("key length", () => {
  it("is a caller error, not a tampered message", () => {
    expect(() => open(new Uint8Array(31), "host", "event", v.seal[0].room, v.seal[0].body)).toThrow(/32 bytes/);
    expect(() => seal(new Uint8Array(31), "host", "event", v.seal[0].room, "e1", utf8("x"))).toThrow(/32 bytes/);
  });
});
