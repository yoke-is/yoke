import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("names the wait the limit watcher keeps, in minutes", () => {
  const rust = readFileSync(new URL("../src-tauri/src/limit_move.rs", import.meta.url), "utf8");
  const minutes = rust.match(/pub const RESETS_SOON: i64 = (\d+) \* 60;/)?.[1];
  expect(minutes).toBeTruthy();
  expect(readFileSync(new URL("./settings.ts", import.meta.url), "utf8")).toContain(`resets within ${minutes} minutes`);
});
