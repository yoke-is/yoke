import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

const script = fileURLToPath(new URL("../relay/scripts/leave-smoke.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function tokens() {
  const dir = mkdtempSync(join(tmpdir(), "leave-smoke-"));
  dirs.push(dir);
  const exp = Math.floor(Date.now() / 1000) + 600;
  return ["host", "viewer", "collab"].map((who) => {
    const file = join(dir, `${who}.json`);
    writeFileSync(file, JSON.stringify({ token: `secret-${who}-token`, org: `org_${who}`, exp }));
    return file;
  });
}

function run(relay: string) {
  return new Promise<{ code: number | null; out: string }>((resolve) =>
    execFile(process.execPath, [script, ...tokens()], { env: { ...process.env, YOKE_RELAY: relay } },
      (err, stdout, stderr) => resolve({ code: err ? (err.code as number) : 0, out: stdout + stderr })));
}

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
    return { ...(await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)), seen };
  } finally {
    server.close();
  }
}

test("refuses any relay but staging or a local one", async () => {
  const result = await run("https://yoke.is");
  expect(result.code).not.toBe(0);
  expect(result.out).toContain("refusing relay https://yoke.is");
});

test("a room whose check fails is still deleted, and no token is printed", async () => {
  // The Viewer's redeem is refused, so the second check fails.
  const result = await smoke((method, url) => {
    if (method === "POST" && url === "/api/rooms") return [201, { room: "r1" }];
    if (url === "/api/rooms/r1/invites") return [201, { secret: "inv" }];
    if (url === "/api/rooms/r1/redeem") return [403, { error: "forbidden" }];
    return [204];
  });
  expect(result.code).not.toBe(0);
  expect(result.out).toContain("FAIL: the Viewer redeems its invite");
  expect(result.seen).toContain("DELETE /api/rooms/r1");
  expect(result.out).toContain("disposable room deleted (204)");
  expect(result.out).not.toMatch(/secret-\w+-token/);
}, 20_000);

test("a rate limit reads as throttling, and the room is still deleted", async () => {
  const result = await smoke((method, url) => {
    if (method === "POST" && url === "/api/rooms") return [201, { room: "r1" }];
    if (url === "/api/rooms/r1/invites") return [429, { error: "rate_limited" }];
    return [204];
  });
  expect(result.code).not.toBe(0);
  expect(result.out).toContain("THROTTLED");
  expect(result.seen).toContain("DELETE /api/rooms/r1");
}, 20_000);

// Up to the sockets: a room, a Viewer admitted and a Collaborator waiting.
function upToSockets(rest: (method: string, url: string) => [number, unknown?] = () => [204]) {
  let redeems = 0;
  return (method: string, url: string): [number, unknown?] => {
    if (method === "POST" && url === "/api/rooms") return [201, { room: "r1" }];
    if (url === "/api/rooms/r1/invites") return [201, { secret: "inv" }];
    if (url === "/api/rooms/r1/redeem")
      return ++redeems === 1 ? [201, { role: "viewer", member: "user_v" }] : [201, { role: "collaborator", member: "user_c", admitted: false }];
    return rest(method, url);
  };
}

test("a socket that can't open fails the run instead of hanging, and the room is still deleted", async () => {
  // The stand-in answers HTTP only, so each socket's upgrade fails.
  const result = await smoke(upToSockets());
  expect(result.code).not.toBe(0);
  expect(result.out).toContain("the socket failed to open");
  expect(result.seen).toContain("DELETE /api/rooms/r1");
}, 30_000);

test("a room the relay won't delete fails the run", async () => {
  const result = await smoke(upToSockets((method, url) => (method === "DELETE" && url === "/api/rooms/r1" ? [500, { error: "internal" }] : [204])));
  expect(result.code).not.toBe(0);
  expect(result.out).toContain("FAIL disposable room deleted (500)");
}, 30_000);
