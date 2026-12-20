import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

describe("a room whose Durable Object fails", () => {
  it("answers room_unavailable on every room route, not an opaque 500", async () => {
    const failing = {
      ...env,
      ROOMS: { idFromName: (n: string) => n, get: () => ({ fetch: async () => { throw new Error("Durable Object reset"); } }) },
    } as unknown as Env;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const room = `https://relay.test/api/rooms/${"a".repeat(32)}`;
    for (const request of [
      new Request(`${room}/ws`, { headers: { upgrade: "websocket" } }),
      new Request(`${room}/redeem`, { method: "POST" }),
      new Request(room, { method: "DELETE" }),
    ]) {
      const res = await worker.fetch(request, failing);
      expect([res.status, res.headers.get("x-yoke-error"), await res.json()]).toEqual([503, "room_unavailable", { error: "room_unavailable" }]);
    }
    // The cause stays in the Worker's own log.
    expect(String(logged.mock.calls[0]?.[1])).toContain("Durable Object reset");
  });
});
