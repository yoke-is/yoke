import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

// The Mac's address for anonymous usage is set for its releases. An iPhone build that read it would
// send usage while the iPhone's own setting is still off.
it("nothing that builds the iPhone app names the Mac's usage setting", () => {
  const paths = ["src-tauri-ios", "scripts/ios-*", ".github/workflows/testflight.yml", ".github/workflows/ios.yml"];
  const files = execFileSync("git", ["ls-files", "-z", "--", ...paths], { encoding: "utf8" }).split("\0").filter((f) => f && existsSync(f));
  const naming = (setting: string) => files.filter((f) => readFileSync(f, "utf8").includes(setting));
  expect(naming("YOKE_EVENTS_URL")).toEqual([]);
  // The files are the right ones: the iPhone's own setting is among them.
  expect(naming("YOKE_IOS_EVENTS_URL")).toContain("src-tauri-ios/build.rs");
});
