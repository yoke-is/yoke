// The window's three columns are sized in styles.css alone. jsdom has no layout, so this reads the
// `.window` rule and evaluates its column widths the way the browser would for a window width.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const block = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/\./g, "\\.")}\\s*\\{([^}]*)\\}`))![1];

/** Pixel widths of the sidebar, chat and agents panel for a window `vw` wide and the saved widths. */
function columns(vw: number, saved: { side?: number; panel?: number } = {}, noPanel = false) {
  const vars: Record<string, string> = {};
  const rules = noPanel ? [block(".window"), block(".window.no-panel")] : [block(".window")];
  for (const r of rules) for (const [, name, value] of r.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[name] = value.trim();
  const rule = rules[rules.length - 1];
  if (saved.side) vars["--side-w"] = `${saved.side}px`;
  if (saved.panel) vars["--panel-w"] = `${saved.panel}px`;
  const resolve = (expr: string): number => {
    let js = expr;
    for (let i = 0; i < 10 && js.includes("var("); i++) {
      js = js.replace(/var\((--[\w-]+)(?:,\s*([^()]+))?\)/g, (_, name: string, fallback?: string) => `(${vars[name] ?? fallback})`);
    }
    js = js.replace(/(\d+(?:\.\d+)?)vw/g, (_, n: string) => String((Number(n) * vw) / 100)).replace(/px/g, "").replace(/calc\(/g, "(").replace(/\b(max|min)\(/g, "Math.$1(");
    if (!/^[\d\s.+\-*/(),Mathmaxin]*$/.test(js)) throw Error(`unexpected CSS in ${expr}: ${js}`);
    return Function(`return ${js}`)() as number;
  };
  const tracks = rule.match(/grid-template-columns:\s*([^;]+);/)![1].trim().split(/\s+(?![^(]*\))/);
  const [side, , panel = 0] = tracks.map((t) => (t.startsWith("minmax") ? NaN : resolve(t)));
  return { side, chat: vw - side - panel, panel };
}

describe("window columns", () => {
  it("keep the chosen pane widths when the window has room", () => {
    expect(columns(1280)).toEqual({ side: 232, chat: 784, panel: 264 });
    expect(columns(1440, { side: 300, panel: 324 })).toEqual({ side: 300, chat: 816, panel: 324 });
  });

  it("give the chat at least 360px at the smallest window by narrowing the panes", () => {
    const narrow = columns(760);
    expect(narrow.chat).toBeGreaterThanOrEqual(360);
    expect(narrow.side).toBeGreaterThanOrEqual(180);
    expect(narrow.panel).toBeGreaterThanOrEqual(200);
    expect(columns(1280, { side: 420, panel: 520 }).chat).toBeGreaterThanOrEqual(360);
  });

  it("keep the chosen sidebar width at the smallest window when there is no agents panel", () => {
    expect(columns(760, {}, true)).toEqual({ side: 232, chat: 528, panel: 0 });
  });
});
