import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

const script = fileURLToPath(new URL("../relay/scripts/project-smoke.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

// Runs the smoke against a stand-in relay on 127.0.0.1; `reply` answers each request.
async function smoke(reply: (method: string, url: string) => [number, unknown?]) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const [status, body] = reply(req.method ?? "", req.url ?? "");
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body === undefined ? "" : JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as AddressInfo).port;
    const dir = mkdtempSync(join(tmpdir(), "project-smoke-"));
    dirs.push(dir);
    const exp = Math.floor(Date.now() / 1000) + 600;
    writeFileSync(join(dir, "host.json"), JSON.stringify({ token: "h", org: "org_a", exp }));
    writeFileSync(join(dir, "guest.json"), JSON.stringify({ token: "g", org: "org_b", exp }));
    const run = await new Promise<{ code: number | null; stderr: string }>((resolve) =>
      execFile(process.execPath, [script, join(dir, "host.json"), join(dir, "guest.json")],
        { env: { ...process.env, YOKE_RELAY: `http://127.0.0.1:${port}` } },
        (err, _out, stderr) => resolve({ code: err ? (err.code as number) : 0, stderr })));
    return { ...run, seen };
  } finally {
    server.close();
  }
}

test("a room whose first check fails is still deleted", async () => {
  // The room is created with the wrong guest scope, so the first check fails.
  const run = await smoke((method, url) =>
    method === "POST" && url === "/api/rooms" ? [201, { room: "r1", guest_scope: "org" }] : [204]);
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain("FAIL: host shares a project room");
  expect(run.seen).toContain("DELETE /api/rooms/r1");
}, 20_000);

test("a rate-limited room creation reads as throttling, not a refused guest, and the room is still deleted", async () => {
  let creates = 0;
  const run = await smoke((method, url) => {
    if (method !== "POST" || url !== "/api/rooms") return [204];
    return ++creates === 1 ? [201, { room: "r1", guest_scope: "project" }] : [429, { error: "rate_limited" }];
  });
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain("THROTTLED");
  expect(run.stderr).not.toContain("FAIL: guest can't create rooms");
  expect(run.seen).toContain("DELETE /api/rooms/r1");
}, 20_000);
