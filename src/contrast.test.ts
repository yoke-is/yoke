import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PRIORITIES, STATUS_COLOR } from "./boardLogic";

// WCAG 2.x contrast for the text colours the app actually sets, on the surfaces they sit on.
const css = ["styles.css", "board.css", "agents.css", "voice/voice.css", "canvas/canvas.css", "web/shell.css", "theme.css"]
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

/** What `vars` gives in the dark theme. */
function darkVars(): Map<string, string> {
  const block = /^:root\[data-theme="dark"\] \{([^}]*)\}/m.exec(css)![1];
  return new Map([...vars(), ...[...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()] as const)]);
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

function contrast(a: string, b: string, all = vars()): number {
  const [hi, lo] = [luminance(hex(a, all)), luminance(hex(b, all))].sort((x, y) => y - x);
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
  ["--ok-text", ["--white", "--side", BUBBLE, "#fafaf8"]],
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

  // Dark, amber keeps its own ink (--on-light); the light bubble and banner colours have tokens.
  const dark = darkVars();
  const DARK: [string, string[]][] = [
    ...PAIRS.map(([ink, on]): [string, string[]] => [ink, [...on.filter((s) => s.startsWith("--") && s !== "--amber"), "--ground"]]),
    ["--on-light", ["--amber"]],
    ["--white", ["--ink", "--danger", "--bad"]],
    ["--danger", ["--bad-wash"]],
    ["--warn-ink", ["--warn-wash"]],
    ["--info-ink", ["--info-wash"]],
    ["--toast-ink", ["--toast"]],
    ["--on-colour", ["--alarm"]],
    ["--ink", ["--epic", "--wash", "--screen"]],
    ["--muted", ["--epic", "--wash", "--screen"]],
  ];
  for (const [ink, surfaces] of DARK) for (const surface of surfaces) {
    it(`dark: ${ink} on ${surface} is at least 4.5:1`, () => {
      expect(contrast(`var(${ink})`, `var(${surface})`, dark)).toBeGreaterThanOrEqual(4.5);
    });
  }
  for (const mark of ["--ok", "--bad", "--warn-mark", "--idle"]) {
    it(`dark: the ${mark} status mark is at least 3:1`, () => {
      for (const on of ["--white", "--side", "--side-hover", "--side-sel", "--epic"]) expect(contrast(`var(${mark})`, `var(${on})`, dark), on).toBeGreaterThanOrEqual(3);
    });
  }

  it("the note on a big black choice of the web app's start page is at least 4.5:1", () => {
    const color = (rule: string) => new RegExp(`^${rule.replaceAll(".", "\\.")} \\{[^}]*\\bcolor: ([^;]+);`, "m").exec(css)?.[1];
    const button = /^\.btn \{[^}]*\bbackground: ([^;]+);/m.exec(css)![1];
    expect(contrast((color(".web-choice .note") ?? color(".note"))!, button)).toBeGreaterThanOrEqual(4.5);
  });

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
  // The switcher's own square, and each one in its menu, in both themes.
  for (const [theme, colours] of [["light", vars()], ["dark", dark]] as const) for (const where of [".project-switch", ".proj"]) for (const status of statuses) {
    it(`${theme}: the ${where} square's letter on ${status} is at least 4.5:1`, () => {
      const rule = square(`${where} .mono.${status}`);
      const bg = prop(rule, "background");
      const letter = prop(rule, "color") ?? prop(square(`${where} .mono`), "color");
      expect(bg && letter).toBeTruthy();
      expect(contrast(letter!, bg!, colours)).toBeGreaterThanOrEqual(4.5);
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

  it("the web app's Yoke for Mac banner is ink on amber, at least 4.5:1", () => {
    const rule = square(".web-mac-banner");
    expect(prop(rule, "background")).toBe("var(--amber)");
    expect(contrast(prop(rule, "color")!, prop(rule, "background")!)).toBeGreaterThanOrEqual(4.5);
  });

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

// A status mark is an icon or a dot, not text: WCAG 1.4.11 asks 3:1 on the surfaces it sits on.
describe("status mark contrast", () => {
  const reference = readFileSync(new URL("components/agentReference.css", import.meta.url), "utf8");
  it("the amber agent mark and the amber agent pill use --warn-mark", () => {
    expect(css).toMatch(/\.agent\.mark-amber \.kind[^{]*\{ color: var\(--warn-mark\); \}/);
    expect(reference).toMatch(/\.agent-pill\.mark-amber \{ --agent-status: var\(--warn-mark\); \}/);
  });
  for (const surface of ["--white", "--side", "--side-hover", "--side-sel", BUBBLE]) {
    const bg = surface.startsWith("--") ? `var(${surface})` : surface;
    it(`--warn-mark on ${surface} is at least 3:1`, () => {
      expect(contrast("var(--warn-mark)", bg)).toBeGreaterThanOrEqual(3);
    });
  }
  it("the amber project square's white letter is at least 4.5:1", () => {
    expect(css).toMatch(/\.proj \.mono\.amber \{ background: var\(--warn-mark\); \}/);
    expect(contrast("#ffffff", "var(--warn-mark)")).toBeGreaterThanOrEqual(4.5);
  });

  // The Board's blocked dot and epic strip sit on its white task cards and its #fafaf8 page; the same
  // dot is a bead pill's in chat bubbles and sidebar rows.
  const BOARD = ["var(--white)", "#fafaf8", "var(--side)", "var(--side-sel)", BUBBLE];
  it("the Board's blocked colour is at least 3:1 where its dots and strips sit", () => {
    for (const bg of BOARD) expect(contrast(STATUS_COLOR.blocked, bg), bg).toBeGreaterThanOrEqual(3);
  });
  // An epic's card is tinted, so its text, dots and strips sit on the tint instead of white.
  it("everything on an epic's tinted card reads: text at 4.5:1, status marks at 3:1", () => {
    const tint = "var(--epic-card)";
    for (const text of ["var(--ink)", "var(--b-muted)", "var(--b-faint)", "#a61b1b"]) expect(contrast(text, tint), text).toBeGreaterThanOrEqual(4.5);
    for (const mark of [...Object.values(STATUS_COLOR), "var(--warn-mark)"]) expect(contrast(mark, tint), mark).toBeGreaterThanOrEqual(3);
  });
  it("a card's wait dot and the unblock border are at least 3:1 on white", () => {
    const dot = /\.card \.why::before \{[^}]*background: ([^;]+);/.exec(css)?.[1];
    const border = /\.drawer \.unblock \{[^}]*border: [\d.]+px solid ([^;]+);/.exec(css)?.[1];
    expect(dot, "the .card .why::before rule in board.css").toBeTruthy();
    expect(border, "the .drawer .unblock rule in board.css").toBeTruthy();
    for (const mark of [dot!, border!]) expect(contrast(mark, "var(--white)"), mark).toBeGreaterThanOrEqual(3);
  });
  it("the What's new demo's waiting agent turns the app's amber mark colour", () => {
    const demos = readFileSync(new URL("components/whatsNewDemos.css", import.meta.url), "utf8");
    const wait = /@keyframes demo-wait \{[^}]*\}\s*50% \{ color: ([^;]+); \}/.exec(demos)?.[1];
    expect(wait, "the demo-wait keyframes in whatsNewDemos.css").toBe("var(--warn-mark)");
  });
});
