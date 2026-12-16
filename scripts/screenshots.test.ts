import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

/** A page stand-in: `shows` lists the selectors that match, `later` the ones that appear on a wait. */
function fakePage(shows: string[], later: string[] = []) {
  const waited: string[] = [];
  const page = {
    locator: (sel: string) => ({
      count: async () => (shows.includes(sel) ? 1 : 0),
      first: () => ({
        waitFor: async () => {
          waited.push(sel);
          if (later.includes(sel)) shows.push(sel);
          if (!shows.includes(sel)) throw Error(`Timeout waiting for ${sel}`);
        },
      }),
    }),
  };
  return { page, waited };
}

it("waits for the framed element and every step's control before the picture is taken", async () => {
  const { ready } = await import("./screenshots/release-features.mjs");
  const steps = [{ text: "a", at: ".drawer .pick" }, { text: "b", at: ".drawer .who" }];
  const { page, waited } = fakePage([".drawer"], [".drawer .pick", ".drawer .who"]);
  await ready(page, ".drawer", steps);
  expect(waited).toEqual([".drawer", ".drawer .pick", ".drawer .who"]);
});

it("says the marked element was redrawn, and to frame by a stable selector, when its mark is gone", async () => {
  const { ready } = await import("./screenshots/release-features.mjs");
  const { page } = fakePage([".drawer .task-assignee"]);
  await expect(ready(page, "[data-release-frame]", [])).rejects.toThrow(/redrew.*stable/);
  await expect(ready(fakePage([".drawer"]).page, ".drawer", [{ text: "Pick someone", at: ".pick" }])).rejects.toThrow(/"Pick someone" \(\.pick\) never showed/);
});

it("gives every scene two or more steps, so any of them can be demoed in a release", async () => {
  const { SCENES } = await import("./screenshots/release-scenes.mjs");
  const short = Object.entries(SCENES).filter(([, s]) => (s.steps?.length ?? 0) < 2).map(([id]) => id);
  expect(short).toEqual([]);
});

it("keeps --all, the check of every scene, away from the bundled release pictures", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const args of [["--all"], ["--all", "--out", "src/assets/whats-new/release"], ["--all", "--out", "x", "--version", "1.2.3"]]) {
    expect(() => execFileSync("node", ["scripts/screenshots/release-features.mjs", ...args], { cwd: root, stdio: "pipe", env: { ...process.env, YOKE_MOCK_URL: "" } })).toThrow(/Pass only --out DIR with --all/);
  }
}, 30_000);

it("points every scene at classes the app still draws", async () => {
  // A class renamed or removed in src/ strands its scene until the next release needs it; the
  // full capture only runs in a non-required job, so check the names here, in the required one.
  const root = fileURLToPath(new URL("../", import.meta.url));
  const src = join(root, "src");
  // Only TypeScript draws elements; a CSS rule can outlive the element it styled.
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  const app = files.map((f) => readFileSync(join(src, f), "utf8")).join("\n");
  // The class as a whole word inside one string or template literal.
  const drawn = (cls: string) => new RegExp(`(["'\`])(?:(?!\\1)[^\\n])*?(?<![\\w-])${cls}(?![\\w-])(?:(?!\\1)[^\\n])*?\\1`).test(app);
  // A class built from a template, such as `lane-${col}`, counts by its fixed prefix in a class string.
  const templated = (cls: string) =>
    cls.includes("-") && new RegExp(`class(Name)?\\W[^\\n]*\`[^\`\\n]*(?<![\\w-])${cls.slice(0, cls.lastIndexOf("-") + 1)}\\$\\{`).test(app);
  // Every selector in the scenes file, helpers included: its string literals, less what's said
  // to the reader (text:, alt:) and module paths.
  const scenes = readFileSync(join(root, "scripts/screenshots/release-scenes.mjs"), "utf8")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/(^|\s)\/\*\*?[\s\S]*?\*\//g, "")
    .replace(/\b(text|alt): (["'])(?:(?!\2).)*\2/g, "");
  const literals = [...scenes.matchAll(/(["'])((?:(?!\1)[^\n\\]|\\.)*)\1/g)].map((m) => m[2]).filter((t) => !t.startsWith("/"));
  const missing = new Set<string>();
  const checked = new Set<string>();
  for (const at of literals) {
    for (const [, cls] of at.matchAll(/(?<!\d)\.(-?[A-Za-z_][\w-]*)/g)) {
      checked.add(cls);
      if (!drawn(cls) && !templated(cls)) missing.add(`.${cls} (${at})`);
    }
  }
  // The scenes name about 55 classes; far fewer means the literal or class pattern stopped matching.
  expect(checked.size).toBeGreaterThan(40);
  expect([...missing]).toEqual([]);
});
