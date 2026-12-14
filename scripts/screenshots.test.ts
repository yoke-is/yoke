import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("publishes generated assets in isolation, preserves newer captures and refuses unsafe inputs", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/screenshots", "-p", "test_publish.py"], { cwd: root, timeout: 45_000, stdio: "pipe" })).not.toThrow();
}, 50_000);

it("finds each feature bullet's demo id in What's new, skips Fixes, and lists bullets with none", async () => {
  const { featureDemos } = await import("./screenshots/release-features.mjs");
  const notes = [
    "# Yoke v1.2.3",
    "## What's new",
    "### Chat",
    "- **Pills:** in chat. <!-- demo:old --> <!-- demo:task-pills -->",
    "- **No picture:** yet.",
    "### Fixes",
    "- A fix.",
    "## Upgrading",
    "- Not a feature. <!-- demo:elsewhere -->",
  ].join("\n");
  expect(featureDemos(notes)).toEqual({ ids: ["task-pills"], missing: ["- **No picture:** yet."] });
});
