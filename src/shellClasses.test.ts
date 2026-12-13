// The app shell's regions are styled by bare class selectors in styles.css. Any other element
// that happens to share one of those class names picks up the region's padding, border and grid
// placement too (a meter bar inside Settings once drew 20px off its own track).

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const src = __dirname;

/** Classes that a rule in styles.css, where the shell's layout lives, places in the shell grid. */
function shellClasses(): string[] {
  const css = readFileSync(join(src, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const found = new Set<string>();
  for (const rule of css.split("}")) {
    // "@media (…) { .x { …" splits into three parts: the rule is the last two.
    const parts = rule.split("{");
    if (parts.length < 2) continue;
    const [selectors, body] = parts.slice(-2);
    if (selectors.includes("@") || !/grid-(column|row|area)\s*:/.test(body)) continue;
    for (const s of selectors.split(",")) {
      const m = /^\s*\.([a-zA-Z][\w-]*)\s*$/.exec(s);
      if (m) found.add(m[1]);
    }
  }
  return [...found];
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

/** Every file that puts class `name` on an element it builds, as a literal class attribute (the
 *  way components build elements here; classList calls and computed names aren't read). */
function usersOf(name: string, files: string[]): string[] {
  const attr = /class(?:Name)?\s*[:=]\s*[`"']([^`"']*)/g;
  return files.filter((f) =>
    [...readFileSync(f, "utf8").matchAll(attr)].some(([, v]) => v.replace(/\$\{[^}]*\}/g, " ").split(/\s+/).includes(name)),
  );
}

describe("the shell's region classes", () => {
  it("finds the regions styles.css places in the grid", () => {
    expect(shellClasses()).toEqual(expect.arrayContaining(["side", "app-bar"]));
  });

  it("belong to one component each, so nothing else inherits a region's styles", () => {
    const files = sources(src);
    const shared = shellClasses()
      .map((c) => [c, usersOf(c, files).map((f) => f.slice(src.length + 1))] as const)
      .filter(([, users]) => users.length > 1);
    expect(shared).toEqual([]);
  });
});
