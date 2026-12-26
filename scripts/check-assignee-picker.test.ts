import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { mkdtempSync } from "./temp-folder";

const script = fileURLToPath(new URL("./check-assignee-picker.mjs", import.meta.url));

it("refuses to run without a screenshot folder instead of writing PNGs into the current folder", () => {
  const cwd = mkdtempSync(join(tmpdir(), "assignee-picker-"));
  const env = { ...process.env, YOKE_MOCK_URL: "http://127.0.0.1:9/dev/mock.html" };
  const r = spawnSync(process.execPath, [script], { cwd, env, encoding: "utf8", timeout: 60_000 });
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("pass a screenshot folder");
  expect(readdirSync(cwd)).toEqual([]);
});
