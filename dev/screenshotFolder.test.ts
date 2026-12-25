import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error: a plain Node script, with no types
import { screenshotFolder } from "./screenshotFolder.mjs";

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const dev = fileURLToPath(new URL("./", import.meta.url));

it("browser checks do not default writes to tracked evidence", () => {
  const unsafe: string[] = [];
  for (const name of readdirSync(dev).filter((name) => name.endsWith(".check.mjs"))) {
    const source = ts.createSourceFile(name, readFileSync(dev + name, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const visit = (node: ts.Node) => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && /^(\.\/)?evidence(?:\/|$)/.test(node.text)) {
        unsafe.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(unsafe).toEqual([]);
});

it("creates a distinct temporary output folder when none is supplied", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const root = await mkdtemp(join(tmpdir(), "check-output-test-"));
  created.push(root);
  vi.stubEnv("TMPDIR", root);
  const first = await screenshotFolder(undefined);
  const second = await screenshotFolder(undefined);
  expect(first).not.toBe(second);
  for (const out of [first, second]) {
    expect(dirname(out)).toBe(root);
    expect((await stat(out)).isDirectory()).toBe(true);
  }
});

it("uses the supplied relative folder, including spaces, and retains existing files", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const root = await mkdtemp(join(tmpdir(), "check-output-test-"));
  created.push(root);
  const folder = relative(process.cwd(), join(root, "chosen folder", "nested"));
  const out = await screenshotFolder(folder);
  expect(out).toBe(resolve(folder));
  await writeFile(join(out, "keep"), "existing picture");
  expect(await screenshotFolder(folder)).toBe(out);
  expect(await readFile(join(out, "keep"), "utf8")).toBe("existing picture");
});

it("refuses an empty output argument instead of writing in the working directory", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(screenshotFolder("")).rejects.toThrow("Output folder must not be empty");
});
