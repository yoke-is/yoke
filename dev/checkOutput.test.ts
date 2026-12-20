import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
// A person's global gitignore must not decide these answers.
const ignored = (path: string) => {
  try {
    return execFileSync("git", ["-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", path], { cwd: root, encoding: "utf8" }).trim();
  } catch { return ""; }
};

it("a dev check run without an output folder leaves its screenshots out of git", () => {
  const rootDefault = readdirSync(`${root}dev`).filter((f) => f.endsWith(".mjs") && /process\.argv\[2\] \?\? ['"]\.['"]/.test(readFileSync(`${root}dev/${f}`, "utf8")));
  expect(rootDefault).toContain("agentsPanelLayout.check.mjs");
  expect(ignored("after-agents-rest.png")).toBe("after-agents-rest.png");
});

it("still tracks pictures kept in folders", () => {
  expect(ignored("src/assets/whats-new/release/chat.png")).toBe("");
  expect(ignored("evidence/web/chunk6/shot.png")).toBe("");
});
