/// <reference types="vite/client" />
import { expect, it } from "vitest";
import { jsonWithin, MAX_JSON_BYTES } from "../src/body";

/** A chunked body of `total` bytes that counts how much of it was read. */
function counted(total: number, chunk = 64 * 1024) {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= total) return c.close();
      const n = Math.min(chunk, total - sent);
      sent += n;
      c.enqueue(new Uint8Array(n).fill(0x20));
    },
  }, { highWaterMark: 0 });
  return { stream, read: () => sent };
}

it("refuses a body whose declared length is over the limit without reading it", async () => {
  const body = counted(4 * 1024 * 1024);
  const request = new Request("https://relay.test/x", { method: "POST", body: body.stream, headers: { "content-length": String(4 * 1024 * 1024) }, duplex: "half" } as RequestInit);
  const r = await jsonWithin(request);
  expect(r).toBeInstanceOf(Response);
  expect((r as Response).status).toBe(413);
  expect(await (r as Response).json()).toEqual({ error: "body_too_large" });
  expect(body.read()).toBeLessThanOrEqual(64 * 1024);
});

it("stops reading a chunked 4 MB body just past the limit", async () => {
  const body = counted(4 * 1024 * 1024);
  const request = new Request("https://relay.test/x", { method: "POST", body: body.stream, duplex: "half" } as RequestInit);
  const r = await jsonWithin(request);
  expect((r as Response).status).toBe(413);
  expect(body.read()).toBeLessThanOrEqual(MAX_JSON_BYTES + 2 * 64 * 1024);
});

it("reads a small body as JSON, and gives null for none, bad JSON or bad UTF-8", async () => {
  const post = (body?: BodyInit) => new Request("https://relay.test/x", { method: "POST", body });
  expect(await jsonWithin(post(JSON.stringify({ org: "org_1" })))).toEqual({ body: { org: "org_1" } });
  expect(await jsonWithin(post())).toEqual({ body: null });
  expect(await jsonWithin(post("{not json"))).toEqual({ body: null });
  expect(await jsonWithin(post(new Uint8Array([0x22, 0xff, 0x22])))).toEqual({ body: null });
  // Exactly the limit is still read.
  const edge = JSON.stringify("x".repeat(MAX_JSON_BYTES - 2));
  expect(await jsonWithin(post(edge))).toEqual({ body: "x".repeat(MAX_JSON_BYTES - 2) });
});

it("no relay route reads a request body whole", async () => {
  const files = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const unbounded = Object.entries(files)
    .filter(([, src]) => /\brequest\.(json|text|arrayBuffer|formData|blob)\s*[<(]/.test(src))
    .map(([path]) => path);
  expect(unbounded).toEqual([]);
});
