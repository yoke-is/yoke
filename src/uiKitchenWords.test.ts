import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// People read project, swarm, lead agent and agent in the app, never the runtime's own
// vocabulary. This scans the text in the UI's string literals: `${…}` interpolations
// (field names such as p.kitchen.host) and one-word strings (kinds, ids) are code, and a
// `class:` value is a style hook, so they are skipped. So is a string that reads as a class
// list wherever it is passed (`button(…, "type-tile type-hire")`): every word is lowercase
// and hyphenated. UI text written that way ("sous-chef clock-out") would be skipped too; a
// sentence always has a plain or capitalized word, so the scan still sees it.

const SRC = fileURLToPath(new URL(".", import.meta.url));
const WORDS = /\b(kitchens?|cooks?|sous|chefs?|hir(?:e|es|ed|ing)|clock(?:s|ed|ing)?[ -]?outs?|retros?)\b/i;
const CLASS_LIST = /^[a-z0-9]+(?:-[a-z0-9]+)+(?:\s+[a-z0-9]+(?:-[a-z0-9]+)+)*$/;
const LITERAL = /(class:\s*)?(?:"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`)/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "upstream" ? [] : sources(p);
    return /\.ts$/.test(d.name) && !/\.test\.ts$/.test(d.name) ? [p] : [];
  });
}

/** `code` with every `${…}` interpolation blanked, nested template literals included. */
function withoutInterpolations(code: string): string {
  let out = "";
  for (let i = 0; i < code.length; i++) {
    if (code[i] !== "$" || code[i + 1] !== "{") {
      out += code[i];
      continue;
    }
    let depth = 0;
    let j = i + 1;
    for (; j < code.length; j++) {
      if (code[j] === "{") depth++;
      else if (code[j] === "}" && --depth === 0) break;
    }
    out += " " + code.slice(i + 1, j + 1).replace(/[^\n]/g, "");
    i = j;
  }
  return out;
}

/** `source` with the second string of each PALETTE_SETTINGS pair emptied. */
function withoutPaletteKeywords(source: string): string {
  // Those are search keywords, never displayed: typing a tool's name, such as kitchen, still finds its setting.
  return source.replace(/PALETTE_SETTINGS = \[[\s\S]*?\] as const;/, (block) =>
    block.replace(/(\[\s*"(?:[^"\\\n]|\\.)*"\s*,\s*)"(?:[^"\\\n]|\\.)*"/g, '$1""'));
}

/** Text in `code`'s string literals that uses a runtime word, as "line: text". */
function kitchenText(source: string): string[] {
  const blank = (c: string) => c.replace(/[^\n]/g, " ");
  const code = withoutInterpolations(withoutPaletteKeywords(source)).replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|\s)\/\/.*$/gm, blank);
  const found: string[] = [];
  for (const m of code.matchAll(LITERAL)) {
    if (m[1]) continue;
    const text = m[2] ?? m[3];
    if (/\s/.test(text.trim()) && WORDS.test(text) && !CLASS_LIST.test(text.trim())) {
      found.push(`${code.slice(0, m.index).split("\n").length}: ${text.trim().replace(/\s+/g, " ").slice(0, 100)}`);
    }
  }
  return found;
}

describe("no kitchen words in the UI", () => {
  it("finds them in text but not in code names or style hooks", () => {
    expect(kitchenText('h("b", {}, "Open its sous");\nx = `the cook ${a}`;\ny = `on ${h}${s ? `, ${w}` : ""} as sous`;')).toEqual(["1: Open its sous", "2: the cook", "3: on as sous"]);
    expect(kitchenText('h("div", { class: "kitchens swarms" }, `Can\'t reach ${p.kitchen.host}.`, "kitchen")')).toEqual([]);
  });

  it("skips a class list passed as a plain argument, but not text with a plain or capitalized word", () => {
    expect(kitchenText('button([icon], add, "type-tile type-hire");')).toEqual([]);
    expect(kitchenText('x = "Re-hire the cook";\ny = "sous-chef notes";\nz = "re-hire cooks";')).toEqual(["1: Re-hire the cook", "2: sous-chef notes", "3: re-hire cooks"]);
    expect(kitchenText('x = "sous-chef clock-out";')).toEqual([]);
  });

  it("skips the palette's hidden search keywords but not its labels", () => {
    const palette = 'export const PALETTE_SETTINGS = [\n  ["Tool paths", "kitchen bd plow"], ["Kitchen paths", "tools"],\n] as const;';
    expect(kitchenText(palette)).toEqual(["2: Kitchen paths"]);
  });

  it.each(sources(SRC).map((p) => p.slice(SRC.length)))("%s", (path) => {
    expect(kitchenText(readFileSync(join(SRC, path), "utf8"))).toEqual([]);
  });
});
