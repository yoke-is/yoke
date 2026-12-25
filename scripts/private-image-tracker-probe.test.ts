import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const probe = fileURLToPath(new URL("./private-image-tracker-probe.py", import.meta.url));

it.each(["output", "output-link", "image", "image-link"])("refuses %s below an ancestor tracker before writing or invoking bd", (kind) => {
  const root = mkdtempSync(join(tmpdir(), "tracker-path-"));
  try {
    const outer = join(root, "outer"), tracker = join(outer, ".beads"), bd = join(root, "bd");
    mkdirSync(tracker, { recursive: true });
    writeFileSync(join(tracker, "keep"), "original bytes");
    writeFileSync(bd, '#!/bin/sh\n: > "$0.called"\nexit 17\n', { mode: 0o755 });
    mkdirSync(join(outer, "inside"));
    symlinkSync(join(outer, "inside"), join(root, "alias"), "dir");
    const unsafe = join(root, kind.endsWith("link") ? "alias" : "outer", "new");
    const output = kind.startsWith("image") ? join(root, "output") : unsafe;
    const image = kind.startsWith("image") ? ["--image-root", unsafe] : [];
    if (image.length) mkdirSync(unsafe);
    const result = spawnSync("python3", ["-I", probe, "--bd", bd, "--output", output, "--phase", "prepare", ...image], { encoding: "utf8", timeout: 10_000 });
    expect(existsSync(`${bd}.called`), "bd must not run beneath an ancestor tracker").toBe(false);
    expect(readdirSync(tracker)).toEqual(["keep"]);
    expect(readFileSync(join(tracker, "keep"), "utf8")).toBe("original bytes");
    expect(existsSync(output)).toBe(false);
    if (image.length) expect(readdirSync(unsafe)).toEqual([]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("ancestor .beads");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);


it.each([false, true])("refuses a tracker in the image root before invoking bd (linked: %s)", (linked) => {
  const root = mkdtempSync(join(tmpdir(), "tracker-image-root-"));
  try {
    const image = join(root, "image"), tracker = join(image, ".beads"), bd = join(root, "bd");
    const output = join(root, "output"), alias = join(root, "alias");
    mkdirSync(tracker, { recursive: true });
    writeFileSync(join(tracker, "keep"), "original bytes");
    writeFileSync(bd, '#!/bin/sh\n: > "$0.called"\nexit 17\n', { mode: 0o755 });
    if (linked) symlinkSync(image, alias, "dir");
    const result = spawnSync("python3", ["-I", probe, "--bd", bd, "--output", output,
      "--phase", "prepare", "--image-root", linked ? alias : image], { encoding: "utf8", timeout: 10_000 });
    expect(existsSync(`${bd}.called`), "bd must not run with a tracker in the image root").toBe(false);
    expect(existsSync(output)).toBe(false);
    expect(readdirSync(image)).toEqual([".beads"]);
    expect(readdirSync(tracker)).toEqual(["keep"]);
    expect(readFileSync(join(tracker, "keep"), "utf8")).toBe("original bytes");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("ancestor .beads");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);
