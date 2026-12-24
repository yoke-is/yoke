// @vitest-environment happy-dom
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const system = { dark: false, listeners: [] as (() => void)[] };
const setSystem = (dark: boolean) => { system.dark = dark; for (const l of system.listeners) l(); };
const shown = () => document.documentElement.dataset.theme;
/** The module as a launch finds it: only what was saved is left. */
async function launch(tell?: (t: string) => void) {
  vi.resetModules();
  system.listeners = [];
  delete document.documentElement.dataset.theme;
  const m = await import("./theme");
  m.startTheme(tell);
  return m;
}

beforeEach(() => {
  localStorage.clear();
  system.dark = false;
  vi.stubGlobal("matchMedia", () => ({ get matches() { return system.dark; }, addEventListener: (_: string, l: () => void) => system.listeners.push(l) }));
});

describe("the theme", () => {
  it("follows the system by default, and changes when it does", async () => {
    const m = await launch();
    expect([m.theme(), shown()]).toEqual(["system", "light"]);
    const changed = vi.fn();
    window.addEventListener(m.THEME_CHANGED, changed);
    setSystem(true);
    expect(shown()).toBe("dark");
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("keeps the person's choice over the system's, and after a restart", async () => {
    const tell = vi.fn();
    (await launch(tell)).chooseTheme("dark");
    expect(shown()).toBe("dark");
    expect(tell).toHaveBeenCalledWith("dark");
    const again = vi.fn();
    const m = await launch(again);
    expect([m.theme(), shown()]).toEqual(["dark", "dark"]);
    expect(again).toHaveBeenCalledWith("dark");
    m.chooseTheme("light");
    setSystem(true);
    expect(shown()).toBe("light");
    m.chooseTheme("system");
    expect(shown()).toBe("dark");
    expect(again).toHaveBeenLastCalledWith("system");
  });

  it("follows the system when what was saved isn't a theme, and a choice storage refuses still shows", async () => {
    localStorage.setItem("yoke.theme", "sepia");
    const m = await launch();
    expect(m.theme()).toBe("system");
    const refuse = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    m.chooseTheme("dark");
    refuse.mockRestore();
    expect([m.theme(), shown()]).toEqual(["dark", "dark"]);
  });

  it("offers System, Light and Dark, by click and by arrow key", async () => {
    const m = await launch();
    const el = m.themeChoices();
    document.body.replaceChildren(el);
    const on = () => el.querySelector('[aria-checked="true"]')!.textContent;
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["System", "Light", "Dark"]);
    expect(on()).toBe("System");
    el.querySelectorAll("button")[2]!.click();
    expect([on(), shown()]).toEqual(["Dark", "dark"]);
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    expect([on(), m.theme()]).toEqual(["System", "system"]);
  });
});

const css = (f: string) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, "")).replace(/^@import.*$/gm, "");
const lightRoots = ["src/theme.css", "src/styles.css", "src/agents.css"].flatMap((f) => [...css(f).matchAll(/^:root \{([\s\S]*?)\}/gm)]).map((m) => m[1]!);
const tokens = new Set(lightRoots.flatMap((body) => [...body.matchAll(/(--[\w-]+):/g)].map((m) => m[1]!)));
const LITERAL = /#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d+|(?<![\w-])(?:white|black)(?![\w-])/;

describe("the stylesheets", () => {
  it("name no colour in a rule, so both themes follow", () => {
    const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "src/*.css"], { encoding: "utf8" }).trim().split("\n");
    expect(files.length).toBeGreaterThan(20);
    /** The same in both themes: the picture viewer, which is always dark; ARCI's letters; a mask, whose colour isn't seen; and see-through amber and red. */
    const fixed = (sel: string, d: string) => /\.viewer-|\.arci(-[acri])?$/.test(sel) || /^(-webkit-)?mask-image/.test(d)
      || (/^--thought-/.test(d) && css("src/theme.css").includes(`:root[data-theme="dark"] ${sel} { --thought-color`))
      || !LITERAL.test(d.replace(/rgba?\((255[, ]+(178|196)[, ]+0|166, 27, 27)\s*[,/]\s*0?\.\d+\)/g, ""));
    const found = files.flatMap((f) => [...css(f).matchAll(/([^{}]*)\{([^{}]*)\}/g)].flatMap(([, sel, body]) =>
      body!.split(";").map((d) => d.trim())
        // A token's own value isn't a rule's colour, nor is what a var() of one falls back to.
        .filter((d) => !(d.startsWith("--") && /^:root/.test(sel!.trim())) && LITERAL.test(d.replace(/var\((--[\w-]+),[^()]*\)/g, (v, name: string) => tokens.has(name) ? "" : v)) && !fixed(sel!.trim(), d))
        .map((d) => `${f}: ${sel!.trim().split("\n").pop()} { ${d} }`)));
    expect(found, "use a token from src/theme.css, or add one with a dark value").toEqual([]);
  });

  it("set no fixed white words on a surface that turns light in the dark", () => {
    const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "src/*.css"], { encoding: "utf8" }).trim().split("\n");
    const found = files.flatMap((f) => [...css(f).matchAll(/([^{}]*)\{([^{}]*)\}/g)]
      .filter(([, , body]) => /(^|[;\s])color: var\(--on-colour\)/.test(body!) && /background: var\(--(vc-)?(ink|ok-text|danger|bad|warn)\b/.test(body!))
      .map(([, sel]) => `${f}: ${sel!.trim()}`));
    expect(found, "use --white, which turns over with --ink").toEqual([]);
  });

  it("give plain fields and drop-downs the theme's background in the dark", () => {
    const fields = /:where\(:root\[data-theme="dark"\]\) :where\((.*)\) \{ background-color: var\(--white\); \}/.exec(css("src/theme.css"))![1]!;
    document.body.innerHTML = '<textarea></textarea><select></select><input><input type="text"><input type="checkbox"><input type="range"><button></button>';
    expect([...document.body.children].map((e) => e.matches(fields))).toEqual([true, true, true, true, false, false, false]);
    document.body.replaceChildren();
  });

  it("give every colour token a dark value, or say it is the same in both", () => {
    const theme = css("src/theme.css");
    const dark = new Set([...theme.match(/:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/)![1]!.matchAll(/(--[\w-]+):/g)].map((m) => m[1]!));
    const same = new Set(["--amber", "--amber-strong", "--sheet", "--on-light", "--art", "--on-colour", "--alarm"]);
    const light = lightRoots
      .flatMap((body) => [...body.matchAll(/(--[\w-]+):\s*(?:#|\d+ \d+ \d+)/g)].map((t) => t[1]!));
    expect(light.length).toBeGreaterThan(40);
    expect(light.filter((t) => !dark.has(t) && !same.has(t))).toEqual([]);
  });
});
