// A reply that came from another project is told apart by the project name in its header,
// not by a rule down its left edge: Yoke draws no left-edge bars, neutral ones included.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL(".", import.meta.url));

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "upstream" ? [] : cssFiles(p);
    return d.name.endsWith(".css") ? [p] : [];
  });
}

/** The left width in a border-width shorthand of one to four values. */
function leftWidth(value: string): string {
  const v = value.split(/\s+/);
  return v[v.length === 4 ? 3 : v.length === 1 ? 0 : 1];
}

/**
 * Declarations that draw a left edge on a rule whose selector names `.msg.other`: borders,
 * an inset shadow and a pseudo-element's background, as this app writes them. Best effort,
 * not a CSS parser: a bar written as a negative-offset outer shadow would slip through.
 */
function otherMessageEdges(css: string): string[] {
  const found: string[] = [];
  for (const [, selector, body] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    if (!/\.msg\.other(?![\w-])/.test(selector)) continue;
    const pseudo = /::?(before|after)/.test(selector);
    for (const decl of body.split(";")) {
      const [prop, ...rest] = decl.split(":");
      const name = prop.trim();
      const value = rest.join(":").replace(/!important/, "").trim();
      const zero = /^(0(\.0+)?[a-z]*|none|transparent)(\s|$)/.test(value);
      const edge =
        (/^border-(left|inline-start)(-width|-style|-color)?$/.test(name) && !zero) ||
        (name === "border-width" && !/^0(\.0+)?[a-z]*$/.test(leftWidth(value))) ||
        (name === "box-shadow" && /inset\s+(0?\.\d*[1-9]|[1-9])/.test(value)) ||
        (pseudo && /^(background|background-color)$/.test(name) && !zero);
      if (edge) found.push(`${selector.trim()}: ${decl.trim()}`);
    }
  }
  return found;
}

describe("a reply from another project", () => {
  it("finds a left edge in any spelling", () => {
    expect(otherMessageEdges(".msg.other { border-left: 2px solid var(--rule); }")).toHaveLength(1);
    expect(otherMessageEdges(".thread .msg.other { border-inline-start-width: 1px; }")).toHaveLength(1);
    expect(otherMessageEdges(".msg.other { box-shadow: inset 2px 0 0 var(--rule); }")).toHaveLength(1);
    expect(otherMessageEdges(".msg.other { border-left: 0.5px solid var(--rule); }")).toHaveLength(1);
    expect(otherMessageEdges(".msg.other { border-width: 0 0 0 2px; }")).toHaveLength(1);
    expect(otherMessageEdges(".msg.other { border-width: 2px; }")).toHaveLength(1);
    expect(otherMessageEdges(".msg.other { border-width: 2px 0; }")).toEqual([]);
    expect(otherMessageEdges(".msg.other { border-left-style: solid; }")).toHaveLength(1);
    expect(otherMessageEdges(".msg.other { border-left: 0 !important; }")).toEqual([]);
    expect(otherMessageEdges(".msg.other { box-shadow: inset 0.5px 0 0 var(--rule); }")).toHaveLength(1);
    expect(otherMessageEdges(".msg.other::before { background: var(--rule); }")).toHaveLength(1);
    expect(otherMessageEdges(".msg.other::after { background-color: var(--rule); }")).toHaveLength(1);
    expect(otherMessageEdges(".msg.other { border-left: 0; padding-left: 0; border-width: 0; }")).toEqual([]);
    expect(otherMessageEdges(".msg.other-note { border-left: 2px solid var(--rule); }")).toEqual([]);
    expect(otherMessageEdges(".msg.me { border-left: 2px solid var(--rule); }")).toEqual([]);
  });

  it("has no left-edge rule in any stylesheet", () => {
    expect(cssFiles(SRC).flatMap((f) => otherMessageEdges(readFileSync(f, "utf8")))).toEqual([]);
  });
});
