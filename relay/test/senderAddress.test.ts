import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { senderAddress } from "../src/senderAddress";

const room = "0".repeat(32);
const LIMITED: [what: string, method: string, path: string][] = [
  ["creating a room", "POST", "/api/rooms"],
  ["asking to join", "POST", `/api/rooms/${room}/shares/${room}/join`],
  ["a page comment", "POST", `/api/rooms/${room}/shares/${room}/comments`],
  ["a page comment read", "GET", `/api/rooms/${room}/shares/${room}/comments`],
  ["a page comment deletion", "DELETE", `/api/rooms/${room}/shares/${room}/comments/comment_0000000001`],
  ["a new video link", "POST", `/api/rooms/${room}/videos/${room}`],
  ["a profile change", "POST", `/api/rooms/${room}/profile-changed`],
  ["a node's data connection", "GET", "/api/nodes/data?user=user_ana&node=n-0123456789abcdef"],
  ["a node's connection", "GET", "/api/nodes/connect?user=user_ana"],
];

describe("the limits per address", () => {
  it("keeps reads from consuming the submission or deletion budget", async () => {
    const counts = new Map<string, number>();
    const limited = { ...env, ROOMS_RL: { limit: async ({ key }: { key: string }) => {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= 10 };
    } } } as unknown as Parameters<typeof worker.fetch>[1];
    const request = (method: string) => worker.fetch(new Request(`https://relay.test/api/rooms/${room}/shares/${room}/comments${method === "DELETE" ? "/comment_0000000001" : ""}`, {
      method, headers: { "cf-connecting-ip": "203.0.113.67" },
    }), limited);
    for (let n = 0; n < 10; n++) expect((await request("GET")).status).not.toBe(429);
    expect((await request("GET")).status).toBe(429);
    for (let n = 0; n < 10; n++) expect((await request("POST")).status).not.toBe(429);
    expect((await request("POST")).status).toBe(429);
    expect((await request("DELETE")).status).not.toBe(429);
  });

  it.each(LIMITED)("count an IPv6 sender by its /64 and an IPv4 one by its address: %s", async (_, method, path) => {
    // One request a key, so a second from the same sender is refused.
    const used = new Set<string>();
    const limited = { ...env, ROOMS_RL: { limit: async ({ key }: { key: string }) => ({ success: !used.has(key) && !!used.add(key) }) } } as unknown as Parameters<typeof worker.fetch>[1];
    const refused = async (from: string) =>
      (await worker.fetch(new Request(`https://relay.test${path}`, { method, headers: { "cf-connecting-ip": from } }), limited)).status === 429;
    expect(await refused("2001:db8:aa:1::1")).toBe(false);
    expect(await refused("2001:db8:aa:1:ffff:1:2:3"), "another address in the same /64").toBe(true);
    expect(await refused("2001:db8:aa:2::1"), "the next /64").toBe(false);
    expect(await refused("203.0.113.4")).toBe(false);
    expect(await refused("203.0.113.5"), "another IPv4 address").toBe(false);
    expect(await refused("::ffff:203.0.113.4"), "the same IPv4 address, written as IPv6").toBe(true);
  });
});

describe("senderAddress", () => {
  const of = (from?: string) => senderAddress(new Request("https://relay.test/", { headers: from === undefined ? {} : { "cf-connecting-ip": from } }));
  it.each([
    ["2001:0DB8:00aa:0001:ffff:1:2:3", "2001:db8:aa:1::"],
    ["2001:db8:aa:1::", "2001:db8:aa:1::"], // As the self-hosted front door already wrote it.
    ["::1", "0:0:0:0::"],
    ["0:0:0:0::", "0:0:0:0::"],
    ["1::2:3:4:5:6:7", "1:0:2:3::"],
    ["64:ff9b::198.51.100.7", "64:ff9b:0:0::"],
    ["::ffff:cb00:7104", "203.0.113.4"],
    ["2001:db8:aa:1:0:ffff:cb00:7104", "2001:db8:aa:1::"], // Only looks like that IPv4 address at its end.
    ["240.16.0.1", "240.16.0.1"], // A Pseudo IPv4 address.
  ])("counts %s as %s", (from, key) => expect(of(from)).toBe(key));
  it.each(["not an address", "1:2:3", "::1]/[::2", "1::2::3", "12345::", "2001:db8::1, 2001:db8::2"])("leaves %s as it is", (from) => expect(of(from)).toBe(from));
  it("counts everyone without an address together", () => expect(of()).toBe("unknown"));
});
