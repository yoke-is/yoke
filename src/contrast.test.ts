import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PRIORITIES } from "./boardLogic";

// WCAG 2.x contrast for the text colours the app actually sets, on the surfaces they sit on.
const css = ["styles.css", "board.css", "agents.css", "voice/voice.css", "canvas/canvas.css"]
  .map((f) => readFileSync(new URL(f, import.meta.url), "utf8"))
  .join("\n");

/** The first value each custom property is given, with `var(--x, fallback)` resolved. */
function vars(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [, name, value] of css.matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
    if (!out.has(name)) out.set(name, value.trim());
  }
  return out;
}

function hex(v: string, all = vars()): string {
  const ref = /^var\((--[\w-]+)(?:,\s*([^)]+))?\)$/.exec(v);
  if (ref) return hex(all.get(ref[1]) ?? ref[2] ?? "", all);
  if (!/^#[0-9a-f]{6}$/i.test(v)) throw new Error(`not a #rrggbb colour: ${v}`);
  return v;
}

function luminance(c: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const s = parseInt(c.slice(i, i + 2), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(hex(a)), luminance(hex(b))].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const BUBBLE = "#f4f3ef";
const ERROR_BANNER = "#fbedeb";
// [text colour, surfaces it is set on]
const PAIRS: [string, string[]][] = [
  ["--ink", ["--white", "--side", "--side-hover", "--side-sel", BUBBLE, "--amber"]],
  ["--muted", ["--white", "--side", "--side-hover", "--side-sel", BUBBLE, "#fafaf8"]],
  ["--faint", ["--white", "--side", "--side-hover", BUBBLE]],
  ["--danger", ["--white", ERROR_BANNER, "#fafaf8"]],
  ["--b-muted", ["--white", "--side"]],
  ["--b-faint", ["--white", "--side"]],
  ["--vc-muted", ["--white"]],
  ["--mention-text", ["--white", "--side", "--side-hover", "--side-sel"]],
];

describe("text contrast", () => {
  it("reads the colours from the stylesheets", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21);
    expect(contrast("var(--ink)", "var(--white)")).toBeGreaterThan(15);
    expect(() => hex("var(--no-such-colour)")).toThrow();
  });

  for (const [ink, surfaces] of PAIRS) {
    it(`${ink} is set as a text colour somewhere`, () => {
      expect(css).toMatch(new RegExp(`\\bcolor: var\\(${ink}\\)`));
    });
    for (const surface of surfaces) {
      const bg = surface.startsWith("--") ? `var(${surface})` : surface;
      it(`${ink} on ${surface} is at least 4.5:1`, () => {
        expect(contrast(`var(${ink})`, bg)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  // ARCI letter squares in chat: each letter on its square, white unless the square sets a colour.
  for (const letter of ["a", "r", "c", "i"]) {
    it(`the ${letter.toUpperCase()} letter square is at least 4.5:1`, () => {
      const rule = (sel: string) => new RegExp(`\\.${sel}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
      const own = rule(`arci-${letter}`);
      const bg = /background:\s*(#[0-9a-f]{6})/i.exec(own)?.[1];
      const ink = /(?:^|[;\s])color:\s*(#[0-9a-f]{6})/i.exec(own)?.[1] ?? /(?:^|[;\s])color:\s*(#[0-9a-f]{6})/i.exec(rule("arci"))?.[1];
      expect(bg && ink).toBeTruthy();
      expect(contrast(ink!, bg!)).toBeGreaterThanOrEqual(4.5);
    });
  }

  for (const { p, color } of PRIORITIES) {
    if (color === null) continue;
    it(`white P${p} on its priority colour is at least 4.5:1`, () => {
      expect(contrast("#ffffff", color)).toBeGreaterThanOrEqual(4.5);
    });
  }

  // The sidebar's project square: each status colour, with its letter in the base colour unless the status rule sets one.
  const square = (sel: string) => new RegExp(`${sel.replace(/\./g, "\\.")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  const prop = (body: string, name: string) => new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+);`).exec(body)?.[1].trim();
  const statuses = [...css.matchAll(/\.proj \.mono\.(\w+)\s*\{/g)].map((m) => m[1]);
  it("finds the project square's status colours", () => {
    expect(statuses).toEqual(expect.arrayContaining(["green", "gray", "red", "amber"]));
  });
  for (const status of statuses) {
    it(`the project square's letter on ${status} is at least 4.5:1`, () => {
      const rule = square(`.proj .mono.${status}`);
      const bg = prop(rule, "background");
      const letter = prop(rule, "color") ?? prop(square(".proj .mono"), "color");
      expect(bg && letter).toBeTruthy();
      expect(contrast(letter!, bg!)).toBeGreaterThanOrEqual(4.5);
    });
  }

  for (const level of ["info", "warn", "danger"]) {
    it(`the plan-limit banner's ${level} text is at least 4.5:1`, () => {
      const rule = square(`.limit-${level}`);
      const bg = prop(rule, "background");
      const fg = prop(rule, "color");
      expect(bg && fg).toBeTruthy();
      expect(contrast(fg!, bg!)).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("a text colour given as var(--x, fallback) reads on white, as the variable or its fallback", () => {
    // `color: var(--warn, #e07b00)` drew a 3:1 status orange as text.
    const given = [...css.matchAll(/(?:^|[;{\s])color:\s*(var\(--[\w-]+,\s*#[0-9a-f]{6}\))/gim)].map(([, value]) => value);
    // The stylesheets use this form (var(--bad, #a61b1b) and others): a pattern that stopped
    // matching would check nothing.
    expect(given).toContain("var(--bad, #a61b1b)");
    expect(given.filter((value) => contrast(value, "var(--white)") < 4.5)).toEqual([]);
  });

  // An agent's status mark is an icon or an 8px dot, so WCAG 1.4.11 asks 3:1 of it on every
  // surface it sits on (the agent row, its hover and selection, the app bar, a chat bubble).
  // Gray counts too: an idle row shows no state word, so the mark alone tells idle from the rest.
  // Gray has no mark-gray rule: it is the colour the plain .agent .kind and chat pill start from.
  for (const status of ["green", "red", "gray"]) {
    it(`the ${status} agent mark is at least 3:1 on the surfaces it sits on`, () => {
      const sel = status === "gray" ? "" : `\\.mark-${status}`;
      const mark = new RegExp(`\\.agent${sel} \\.kind[^{]*\\{[^}]*?(?:^|[;\\s])color:\\s*([^;]+);`).exec(css)?.[1].trim();
      expect(mark, `the .agent${sel.replace("\\", "")} .kind rule in agents.css`).toBeTruthy();
      const pill = new RegExp(`\\.msg \\.agent-pill${sel}\\s*\\{[^}]*?--agent-status:\\s*([^;]+);`).exec(
        readFileSync(new URL("components/agentReference.css", import.meta.url), "utf8"),
      )?.[1].trim();
      expect(pill, `the chat pill's ${status} mark in agentReference.css`).toBe(mark);
      for (const surface of ["var(--white)", "var(--side)", "var(--side-hover)", "var(--side-sel)", BUBBLE]) {
        expect(contrast(mark!, surface), surface).toBeGreaterThanOrEqual(3);
      }
    });
  }

  it("amber is never a text colour: it is 1.8:1 on white", () => {
    expect(contrast("var(--amber)", "var(--white)")).toBeLessThan(4.5);
    expect(css).not.toMatch(/(^|[^-])color: var\(--(vc-)?amber\)/m);
  });
});
