import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("names the wait the limit watcher keeps, and that it resumes the agent after it", () => {
  const rust = readFileSync(new URL("../src-tauri/src/limit_move.rs", import.meta.url), "utf8");
  const minutes = rust.match(/pub const RESETS_SOON: i64 = (\d+) \* 60;/)?.[1];
  expect(minutes, "RESETS_SOON in limit_move.rs is no longer written as N * 60: update this test").toBeTruthy();
  const settings = readFileSync(new URL("./settings.ts", import.meta.url), "utf8");
  expect(settings).toContain(`resets within ${minutes} minutes`);
  const agents = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
  expect(agents).toContain(`resets within ${minutes} minutes`);
  expect(settings).toContain("resumes an agent on its own account once its limit has reset");
});
