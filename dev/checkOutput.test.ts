import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
// A person's global gitignore must not decide these answers.
const ignored = (path: string) => {
  try {
    return execFileSync("git", ["-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", path], { cwd: root, encoding: "utf8" }).trim();
  } catch (e) {
    // check-ignore exits 1 for a path it doesn't ignore; anything else is a broken check, not an answer.
    if ((e as { status?: number }).status === 1) return "";
    throw e;
  }
};

it("a dev check run without an output folder leaves its screenshots out of git", () => {
  expect(ignored("after-agents-rest.png")).toBe("after-agents-rest.png");
});

it("still tracks pictures kept in folders", () => {
  expect(ignored("src/assets/whats-new/release/chat.png")).toBe("");
  expect(ignored("evidence/web/chunk6/shot.png")).toBe("");
});
