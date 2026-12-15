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

test("a room whose first check fails is still deleted", async () => {
  const seen: string[] = [];
  // A relay that creates the room but with the wrong guest scope, so the first check fails.
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const created = req.method === "POST" && req.url === "/api/rooms";
    res.writeHead(created ? 201 : 204, { "content-type": "application/json" });
    res.end(created ? JSON.stringify({ room: "r1", guest_scope: "org" }) : "");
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
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("FAIL: host shares a project room");
    expect(seen).toContain("DELETE /api/rooms/r1");
  } finally {
    server.close();
  }
}, 20_000);
