import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const root = fileURLToPath(new URL("..", import.meta.url));

// Python can leave these beside each script it runs, and the worktree cleaner keeps a checkout with untracked files.
it("ignores what Python leaves beside the scripts it runs, and not the scripts", () => {
  const paths = ["scripts/__pycache__/check-ui.cpython-314.pyc", "scripts/tests/__pycache__/test_mutate.cpython-314.pyc", "scripts/new.py", "scripts/tests/test_new.py"];
  // A person's global gitignore must not decide this.
  const ignored = execFileSync("git", ["-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "--stdin"], { cwd: root, encoding: "utf8", env: gitFixtureEnv(), input: `scripts/x.log\n${paths.join("\n")}\n` });
  expect(ignored.trim().split("\n")).toEqual(["scripts/x.log", "scripts/__pycache__/check-ui.cpython-314.pyc", "scripts/tests/__pycache__/test_mutate.cpython-314.pyc"]);
});
