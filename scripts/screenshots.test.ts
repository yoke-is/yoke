import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("publishes generated assets in isolation, preserves newer captures and refuses unsafe inputs", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/screenshots", "-p", "test_publish.py"], { cwd: root, timeout: 45_000, stdio: "pipe" })).not.toThrow();
}, 50_000);

it("finds each feature bullet's demo id in What's new, skips Fixes, and lists bullets with none", async () => {
  const { featureDemos } = await import("./screenshots/release-features.mjs");
  const notes = [
    "# Yoke v1.2.3",
    "## What's new",
    "### Chat",
    "- **Pills:** in chat. <!-- demo:old --> <!-- demo:task-pills -->",
    "- **No picture:** yet.",
    "### Fixes",
    "- A fix.",
    "## Upgrading",
    "- Not a feature. <!-- demo:elsewhere -->",
  ].join("\n");
  expect(featureDemos(notes)).toEqual({ ids: ["task-pills"], missing: ["- **No picture:** yet."] });
});

it("points each step at the middle of what shows of its control, in percent of the picture", async () => {
  const { pointIn } = await import("./screenshots/release-features.mjs");
  const clip = { x: 100, y: 50, width: 800, height: 450 };
  expect(pointIn({ x: 480, y: 250, width: 40, height: 50 }, clip)).toEqual({ x: 50, y: 50 });
  // Half of it is cut off by the picture's left edge: the point is in the half that shows.
  expect(pointIn({ x: 0, y: 50, width: 200, height: 45 }, clip)).toEqual({ x: 6.3, y: 5 });
  expect(pointIn({ x: 480, y: 500, width: 40, height: 50 }, clip)).toBeNull();
  expect(pointIn({ x: 0, y: 250, width: 100, height: 50 }, clip)).toBeNull();
});

/** A page stand-in: `shows` lists the selectors that match, `later` the ones that appear on a wait. */
function fakePage(shows: string[], later: string[] = []) {
  const waited: string[] = [];
  const page = {
    locator: (sel: string) => ({
      count: async () => (shows.includes(sel) ? 1 : 0),
      first: () => ({
        waitFor: async () => {
          waited.push(sel);
          if (later.includes(sel)) shows.push(sel);
          if (!shows.includes(sel)) throw Error(`Timeout waiting for ${sel}`);
        },
      }),
    }),
  };
  return { page, waited };
}

it("waits for the framed element and every step's control before the picture is taken", async () => {
  const { ready } = await import("./screenshots/release-features.mjs");
  const steps = [{ text: "a", at: ".drawer .pick" }, { text: "b", at: ".drawer .who" }];
  const { page, waited } = fakePage([".drawer"], [".drawer .pick", ".drawer .who"]);
  await ready(page, ".drawer", steps);
  expect(waited).toEqual([".drawer", ".drawer .pick", ".drawer .who"]);
});

it("says the marked element was redrawn, and to frame by a stable selector, when its mark is gone", async () => {
  const { ready } = await import("./screenshots/release-features.mjs");
  const { page } = fakePage([".drawer .task-assignee"]);
  await expect(ready(page, "[data-release-frame]", [])).rejects.toThrow(/redrew.*stable/);
  await expect(ready(fakePage([".drawer"]).page, ".drawer", [{ text: "Pick someone", at: ".pick" }])).rejects.toThrow(/"Pick someone" \(\.pick\) never showed/);
});

it("gives every scene two or more steps, so any of them can be demoed in a release", async () => {
  const { SCENES } = await import("./screenshots/release-scenes.mjs");
  const short = Object.entries(SCENES).filter(([, s]) => (s.steps?.length ?? 0) < 2).map(([id]) => id);
  expect(short).toEqual([]);
});

it("keeps --all, the check of every scene, away from the bundled release pictures", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const args of [["--all"], ["--all", "--out", "src/assets/whats-new/release"], ["--all", "--out", "x", "--version", "1.2.3"]]) {
    expect(() => execFileSync("node", ["scripts/screenshots/release-features.mjs", ...args], { cwd: root, stdio: "pipe", env: { ...process.env, YOKE_MOCK_URL: "" } })).toThrow(/Pass only --out DIR with --all/);
  }
}, 30_000);

/** Whether a template piece builds a class name: a `class="` attribute still open in the template's
 *  text so far, or the template's value used as a `class`/`className` property, a `.className =`
 *  assignment or a `classList` argument (through parentheses, a ?: branch, `+`, `||` or `??`). */
function classContext(node: ts.TemplateHead | ts.TemplateMiddle): boolean {
  const template = ts.isTemplateHead(node) ? node.parent : node.parent.parent;
  if (!ts.isTemplateExpression(template)) return false;
  // The template's text up to and including this piece.
  let upTo = template.head.text;
  for (const span of template.templateSpans) {
    if (node === template.head) break;
    upTo += "${}" + span.literal.text;
    if (span.literal === node) break;
  }
  if (/class="[^"]*$/.test(upTo)) return true;
  let use: ts.Node = template;
  for (;;) {
    const up = use.parent;
    if (ts.isParenthesizedExpression(up)) use = up;
    else if (ts.isConditionalExpression(up) && up.condition !== use) use = up;
    else if (ts.isBinaryExpression(up) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(up.operatorToken.kind)) use = up;
    else break;
  }
  const at = use.parent;
  if (ts.isPropertyAssignment(at)) return /^["']?class(Name)?["']?$/.test(at.name.getText());
  if (ts.isBinaryExpression(at)) return [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken].includes(at.operatorToken.kind) && /\.className$/.test(at.left.getText());
  if (ts.isCallExpression(at)) {
    const callee = at.expression.getText();
    return /\.classList\.(add|toggle|replace)$/.test(callee) || (/\.setAttribute$/.test(callee) && at.arguments[0]?.getText().slice(1, -1) === "class");
  }
  return false;
}

/** The text of every string and template piece in a source file, with the property each sits under. */
function literals(file: string, text: string): { text: string; key?: string; head?: boolean; cls?: boolean }[] {
  const out: { text: string; key?: string; head?: boolean; cls?: boolean }[] = [];
  const visit = (node: ts.Node) => {
    const parent = node.parent;
    const key = parent && ts.isPropertyAssignment(parent) && parent.initializer === node ? parent.name.getText() : undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ text: node.text, key });
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) out.push({ text: node.text, head: true, cls: classContext(node) });
    else if (ts.isTemplateTail(node)) out.push({ text: node.text });
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return out;
}

/** The class prefix a template piece ends in, such as `lane-` in `lane lane-${col}`, when it builds a class. */
const classPrefix = (l: { text: string; head?: boolean; cls?: boolean }) =>
  l.head && l.cls && /\S$/.test(l.text) ? l.text.split(/\s+/).pop()!.replace(/^.*class="/, "") : undefined;

it("counts a template's prefix as a class only where it builds one", () => {
  const prefixes = (code: string) => literals("x.ts", code).map(classPrefix).filter(Boolean);
  expect(prefixes("h('div', { class: `lane lane-${k}` });")).toEqual(["lane-"]);
  expect(prefixes("el.innerHTML = `<div class=\"lane ${a} tone-${t}\">`;")).toEqual(["tone-"]);
  expect(prefixes("el.innerHTML = `<b>${n}</b><i class=\"tone-${t}\">${x}</i>`;")).toEqual(["tone-"]);
  expect(prefixes("h('i', { class: on ? `x-${k}` : 'x' });")).toEqual(["x-"]);
  expect(prefixes("el.className += ` v-${k}`; el.setAttribute('class', `u-${k}`);")).toEqual(["v-", "u-"]);
  expect(prefixes("el.className = base + ` y-${k}`;")).toEqual(["y-"]);
  expect(prefixes("el.classList.add(`z-${k}`);")).toEqual(["z-"]);
  expect(prefixes("const id = `msg-${k}`; el.dataset.msg = `mem-${k}`;")).toEqual([]);
  expect(prefixes("h('i', { class: `w-${k}` ? 'a' : 'b' });")).toEqual([]);
});

it("points every scene at classes the app still draws", async () => {
  // A class renamed or removed in src/ strands its scene until the next release needs it; the
  // full capture only runs in a non-required job, so check the names here, in the required one.
  const root = fileURLToPath(new URL("../", import.meta.url));
  const src = join(root, "src");
  // Only TypeScript draws elements; a CSS rule can outlive the element it styled.
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  const tokens = new Set<string>();
  const prefixes = new Set<string>();
  for (const f of files) {
    for (const l of literals(f, readFileSync(join(src, f), "utf8"))) {
      const words = l.text.split(/\s+/).filter(Boolean);
      // "a b" in a class string, or ".a" / "x.a > .b" in a selector string.
      for (const w of words) {
        tokens.add(w);
        for (const [, cls] of w.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)) tokens.add(cls);
      }
      // `lane-${col}`: the fixed text right before the hole ends in the class's prefix.
      const prefix = classPrefix(l);
      if (prefix) prefixes.add(prefix);
    }
  }
  const drawn = (cls: string) => tokens.has(cls) || (cls.includes("-") && prefixes.has(cls.slice(0, cls.lastIndexOf("-") + 1)));
  // Selectors: each step's control, and every other literal in the scenes file (run() and its
  // helpers), less what's said to the reader and module paths.
  const { SCENES } = await import("./screenshots/release-scenes.mjs");
  const path = join(root, "scripts/screenshots/release-scenes.mjs");
  const selectors = [
    ...Object.values(SCENES as Record<string, { steps?: { at: string }[] }>).flatMap((s) => (s.steps ?? []).map((x) => x.at)),
    ...literals(path, readFileSync(path, "utf8")).filter((l) => l.key !== "text" && l.key !== "alt" && !l.text.startsWith("/")).map((l) => l.text),
  ];
  const missing = new Set<string>();
  for (const at of selectors) {
    for (const [, cls] of at.matchAll(/(?<!\d)\.(-?[A-Za-z_][\w-]*)/g)) if (!drawn(cls)) missing.add(`.${cls} (${at})`);
  }
  expect([...missing]).toEqual([]);
});

it("starts capturing when the mock is ready, not when some on-screen copy shows", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./screenshots/capture.mjs", import.meta.url), "utf8");
  // Up to the first view: what capture.mjs takes as the sign that the app has loaded.
  const loaded = source.slice(source.indexOf("page.goto("), source.indexOf("const views"));
  expect(loaded).toContain("html[data-mock-ready]");
  expect(loaded).not.toMatch(/textContent|getByText|hasText/);
});
