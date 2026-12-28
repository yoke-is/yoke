// Every menu, tab list and modal window in src/ is driven from the keyboard by dev/controls.check.mjs, or
// says here why not.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

/** What the browser check leaves out, by the name `controlsIn` gives it, and why. */
const LEFT_OUT: Record<string, string> = {
  ".command-palette": "keeps Tab itself; its arrows move through results, not a menu",
  ".viewer": "keeps Tab itself; attachmentViewer.test.ts",
  ".demo-zoom": "keeps Tab itself; releaseNotes.test.ts",
  ".export-menu": "opening it needs a canvas; src/boardCanvas.test.ts has its focus and Escape",
  "src/components/inlineSketch.ts": "keeps focus itself, as its drawing surface uses Tab; dev/sketchExpand.check.mjs",
  "src/components/modal.ts": "what windows appended to <body> share, with its own Tab and Escape; modal.test.ts",
  "src/components/pagePreview.ts": "a native dialog, which the browser keeps focus in; dev/livePageFocus.check.mjs",
  "src/components/remoteAccessHelp.ts": "keeps Tab itself; remoteAccessHelp.test.ts",
};

const words = (node: ts.Node): string[] =>
  ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) ? [node.text] : node.getChildren().flatMap(words);

/** Whether attribute `name`, given `value`, makes a control the shared keyboard handling drives. */
const drives = (name: string, value: ts.Node) =>
  name === "role" ? words(value).some((w) => w === "menu" || w === "tablist") : name === "aria-modal" && !(ts.isStringLiteralLike(value) && value.text === "false");

/** The menus, tab lists and modal windows `source` makes: by the last class of one drawn with its
 *  attributes in place, or by its file when it gets them later, has no class, or is written as markup. */
function controlsIn(file: string, source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const given = new Map(node.properties.filter(ts.isPropertyAssignment).map((p) => [ts.isStringLiteralLike(p.name) ? p.name.text : p.name.getText(), p.initializer]));
      if ([...given].some(([name, value]) => drives(name, value))) {
        const last = given.has("class") ? words(given.get("class")!).join(" ").trim().split(/\s+/).at(-1) : "";
        found.push(last ? `.${last}` : file);
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "setAttribute") {
      const [name, value] = node.arguments;
      if (name && value && ts.isStringLiteralLike(name) && drives(name.text, value)) found.push(file);
    } else if (words(node).length === 1 && !node.getChildCount() && /<[^>]*\b(role="(menu|tablist)"|aria-modal="true")/.test(words(node)[0])) found.push(file);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return found;
}

const controls = (readdirSync("src", { recursive: true }) as string[])
  .filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts"))
  .map((f) => [join("src", f), readFileSync(join("src", f), "utf8")])
  // Parsing every file takes seconds.
  .flatMap(([file, source]) => (/menu|tablist|aria-modal/.test(source) ? controlsIn(file, source) : []));

const check = ts.createSourceFile("check.mjs", readFileSync("dev/controls.check.mjs", "utf8"), ts.ScriptTarget.Latest, true);
const checked = new Set(words(check).flatMap((w) => w.match(/\.[a-z][\w-]*/g) ?? []));

it("the browser check drives every menu, tab list and modal window", () => {
  const missing = controls.filter((c) => !checked.has(c) && !(c in LEFT_OUT));
  expect(missing, "Add each to dev/controls.check.mjs by its last class, or to LEFT_OUT above with the reason").toEqual([]);
});

it("each has a last class of its own, so one in the check can't stand for another", () => {
  const drawn = controls.filter((c) => c.startsWith("."));
  expect(drawn.filter((c, i) => drawn.indexOf(c) !== i)).toEqual([]);
});

it("leaves out only what is there and isn't checked", () => {
  expect(Object.keys(LEFT_OUT).filter((c) => !controls.includes(c) || checked.has(c))).toEqual([]);
});

it("finds a control however it is made", () => {
  const of = (source: string) => controlsIn("src/x.ts", source);
  expect(of('h("div", { class: "new-menu", role: "menu" })')).toEqual([".new-menu"]);
  expect(of('h("div", {\n  class: wide ? "a tabs wide" : "a tabs",\n  role: "tablist",\n})')).toEqual([".tabs"]);
  expect(of('h("div", { class: `sheet ${look}`, role: "dialog", "aria-modal": "true" })')).toEqual([".sheet"]);
  expect(of('h("div", { role: "menu" })')).toEqual(["src/x.ts"]);
  expect(of('el.setAttribute("role", open ? "menu" : "group")')).toEqual(["src/x.ts"]);
  expect(of('el.setAttribute("aria-modal", String(open))')).toEqual(["src/x.ts"]);
  expect(of("el.innerHTML = `<ul role=\"menu\">`")).toEqual(["src/x.ts"]);
  expect(of('// role: "menu"\nh("b", { role: "menuitem" }); h("dialog", { "aria-modal": "false" }); el.closest(\'[role="menu"], [aria-modal="true"]\')')).toEqual([]);
});
