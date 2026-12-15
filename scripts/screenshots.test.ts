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

it("points each step at the middle of what shows of its control, in percent of the picture", async () => {
  const { pointIn } = await import("./screenshots/release-features.mjs");
  const clip = { x: 100, y: 50, width: 800, height: 450 };
  expect(pointIn({ x: 480, y: 250, width: 40, height: 50 }, clip)).toEqual({ x: 50, y: 50 });
  // Half of it is cut off by the picture's left edge: the point is in the half that shows.
  expect(pointIn({ x: 0, y: 50, width: 200, height: 45 }, clip)).toEqual({ x: 6.3, y: 5 });
  expect(pointIn({ x: 480, y: 500, width: 40, height: 50 }, clip)).toBeNull();
  expect(pointIn({ x: 0, y: 250, width: 100, height: 50 }, clip)).toBeNull();
});

it("gives every scene two or more steps, so any of them can be demoed in a release", async () => {
  const { SCENES } = await import("./screenshots/release-scenes.mjs");
  const short = Object.entries(SCENES).filter(([, s]) => (s.steps?.length ?? 0) < 2).map(([id]) => id);
  expect(short).toEqual([]);
});
