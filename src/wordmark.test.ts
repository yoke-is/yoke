import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Every drawing of the "yoke" wordmark: the app's lockups and the README's dark-background copy.
const WORDMARKS = ["assets/yoke-logo.svg", "assets/yoke-lockup-line.svg", "../docs/readme/yoke-logo-dark.svg"];
const O = "M66 -38 A18 18 0 1 0 66 -2 A18 18 0 1 0 66 -38";
const RAKE_BAR = "M0.4 -66.9 H32.5";

function strokeOf(svg: string, d: string): string | undefined {
  const path = [...svg.matchAll(/<path\b[^>]*>/g)].map((m) => m[0]).find((p) => p.includes(`d="${d}"`));
  return path?.match(/stroke="([^"]+)"/)?.[1];
}

describe("wordmark", () => {
  it.each(WORDMARKS)("%s draws its o in the rake's amber", (file) => {
    const svg = readFileSync(new URL(file, import.meta.url), "utf8");
    const amber = strokeOf(svg, RAKE_BAR);
    expect(amber).toBe("#FFB200");
    expect(strokeOf(svg, O)).toBe(amber);
  });

  it("every brand kit file with the letters draws its o in the rake's amber", () => {
    const brand = new URL("../docs/brand/", import.meta.url);
    const files = ["wordmark", "lockup", "lockup-line"].flatMap((mark) => ["light", "dark"].map((bg) => `yoke-${mark}-on-${bg}.svg`));
    expect(readdirSync(brand)).toEqual(expect.arrayContaining(files));
    for (const file of files) expect(strokeOf(readFileSync(new URL(file, brand), "utf8"), O), file).toBe("#FFB200");
  });
});
