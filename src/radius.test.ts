import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Yoke never uses fully rounded "pill" shapes. Buttons, inputs, chips, badges and switches get a small
// radius (4-8px); only true circles (equal width and height: dots, avatars, a switch's knob) use 50%.

const SRC = fileURLToPath(new URL(".", import.meta.url));
const MAX_PX = 14; // the chat bubbles' corner, the largest radius in the app
const MAX_EM = 0.8;
// Thinner than this is a line or a meter bar, not a pill: its rounded ends are barely visible.
const MIN_PILL_PX = 12;

function files(dir: string, exts: string[]): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "upstream" ? [] : files(p, exts);
    return exts.some((e) => d.name.endsWith(e)) ? [p] : [];
  });
}

const decl = (body: string, prop: string) =>
  body.match(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`))?.[1].trim();

/**
 * Every reason a rule's border-radius reads as a pill; empty when it doesn't. A heuristic: it reads each
 * property's first declaration in the rule, takes a circle to be equal width and height strings, and
 * only sees heights set in px, so a capsule sized by padding alone passes.
 */
function pillProblems(body: string, { sizeOnly = false } = {}): string[] {
  const radius = decl(body, "border-radius");
  if (!radius) return [];
  const width = decl(body, "width");
  const height = decl(body, "height");
  const problems: string[] = [];
  for (const v of radius.split(/\s+/)) {
    const n = parseFloat(v);
    if (v.endsWith("%")) {
      if (n > 50) problems.push(`${v} is pill-sized`);
      else if (!sizeOnly && n === 50 && !(width && width === height)) problems.push(`${v} on a non-circle`);
    } else if (v.endsWith("em") && !v.endsWith("rem")) {
      if (n > MAX_EM) problems.push(`${v} is pill-sized`);
    } else if (v.endsWith("px") || v.endsWith("rem") || /^\d+(\.\d+)?$/.test(v)) {
      const px = v.endsWith("rem") ? n * 16 : n; // unitless (a style object) is px
      if (px > MAX_PX) problems.push(`${v} is pill-sized`);
      const h = height?.endsWith("px") ? parseFloat(height) : null;
      if (h && h >= MIN_PILL_PX && px >= h / 2 && width !== height) problems.push(`${v} is half its ${height} height`);
    }
  }
  return problems;
}

/**
 * Pill radii written outside a stylesheet: inline styles, style objects, class names. Only literal values
 * are read, and only for size: without the element's width and height a 50% can't be told from a circle.
 * rounded-full is always refused (use a 50% in CSS for a circle).
 */
function inlineProblems(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/border-?radius["']?\s*[:=]\s*["'`]?([^;"'`},\n]+)|rounded-full/gi)) {
    if (!m[1]) { out.push("rounded-full"); continue; }
    const value = m[1].trim().split(/\s*\/\//)[0];
    for (const p of pillProblems(`border-radius: ${value}`, { sizeOnly: true })) out.push(`${m[0].trim()} → ${p}`);
  }
  return out;
}

describe("no pill radii", () => {
  it("every border-radius in the app's CSS is small, or 50% on a true circle", () => {
    const bad: string[] = [];
    for (const f of files(SRC, [".css"])) {
      const css = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        for (const p of pillProblems(body)) bad.push(`${relative(SRC, f)}: ${selector.trim()} → ${p}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("no pill radii in inline styles or markup either", () => {
    const exts = [".ts", ".js", ".html"];
    const sources = [...files(SRC, exts), ...files(join(SRC, "../dev"), exts)]
      .filter((f) => !/\.(test|spec)\.[tj]s$/.test(f));
    const bad: string[] = [];
    for (const f of sources) {
      for (const p of inlineProblems(readFileSync(f, "utf8"))) bad.push(`${relative(SRC, f)}: ${p}`);
    }
    expect(bad).toEqual([]);
  });

  it("catches 999px, half-height capsules and 50% on non-circles; spares circles", () => {
    expect(pillProblems("padding: 3px 7px; border-radius: 999px;")).toEqual(["999px is pill-sized"]);
    expect(pillProblems("width: 26px; height: 15px; border-radius: 8px;")).toEqual(["8px is half its 15px height"]);
    expect(pillProblems("padding: 4px; border-radius: 50%;")).toEqual(["50% on a non-circle"]);
    expect(pillProblems("width: 8px; height: 8px; border-radius: 50%;")).toEqual([]);
    expect(pillProblems("height: 6px; border-radius: 3px;")).toEqual([]);
    expect(pillProblems("border-radius: 999")).toEqual(["999 is pill-sized"]);
    expect(pillProblems("padding: 3px 7px; border-radius: 4px;")).toEqual([]);
  });

  it("reads inline styles, style objects and class names for size only", () => {
    expect(inlineProblems(`el.style.borderRadius = "999px";`)).toEqual([`borderRadius = "999px → 999px is pill-sized`]);
    expect(inlineProblems(`{ borderRadius: 999 } // pill`)).toEqual(["borderRadius: 999 → 999 is pill-sized"]);
    expect(inlineProblems(`<i style="border-radius:18px">`)).toEqual(["border-radius:18px → 18px is pill-sized"]);
    expect(inlineProblems(`<span class="rounded-full">`)).toEqual(["rounded-full"]);
    expect(inlineProblems(`{ borderRadius: 4 }`)).toEqual([]);
    expect(inlineProblems(`<i style="width:8px;height:8px;border-radius:50%">`)).toEqual([]);
    expect(inlineProblems(`{ borderRadius: "999%" }`)).toEqual([`borderRadius: "999% → 999% is pill-sized`]);
    expect(inlineProblems("`border-radius: 4px\n  z-index: 100`")).toEqual([]);
  });
});


it("task reference marks are rounded squares in chat and on the Board", () => {
  for (const [file, selector] of [["styles.css", ".bead-pill .dot"], ["board.css", ".board-view .chip::before"]]) {
    const css = readFileSync(join(SRC, file), "utf8");
    const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, head]) => head.trim() === selector);
    expect(rule, selector).toBeDefined();
    expect(decl(rule![2], "width")).toBe("7px");
    expect(decl(rule![2], "height")).toBe("7px");
    expect(decl(rule![2], "border-radius")).toBe("2px");
  }
});
