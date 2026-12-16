// The app's webview (WebKit) only lets a click write the clipboard while that click is still
// being handled. A write that runs after an await, or in a `.then` callback, has lost the click:
// WebKit refuses it with NotAllowedError, while Chromium checks and happy-dom tests pass. Text
// that isn't known yet goes as a pending ClipboardItem started inside the click instead.
// Known limits: a write is judged inside its nearest function only (a write in a forEach callback
// after an outer await gets through), and a wrapper is followed only when its whole body is the
// write, like `copy: (t) => navigator.clipboard.writeText(t)`.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL(".", import.meta.url));

// Writes known to run late, each tracked to be fixed. An entry names the file and the function
// the write is in; take it out once the write moves inside the click.
const KNOWN_LATE = new Set([
  "room.ts:createLink", // PR #905
  "guestOwner.ts:invite", // yoke-98kgs.5
  "guestOwner.ts:createLink", // yoke-98kgs.5
  "openInApp.ts:openInApp", // yoke-2bud0.1, through msgMenu's copy
  // Only where ClipboardItem is missing, which the app's WebKit has.
  "components/copyButton.ts:writeClipboard",
]);

const isFunction = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);

const isDirectWrite = (n: ts.Node): n is ts.CallExpression =>
  ts.isCallExpression(n) &&
  ts.isPropertyAccessExpression(n.expression) &&
  /^(writeText|write)$/.test(n.expression.name.text) &&
  /(^|\.)clipboard$/.test(n.expression.expression.getText());

/** A call to `navigator.clipboard`, or to a wrapper in `wrappers`: a field one as `x.copy(t)`, a
 *  const one as `copy(t)`, so an unrelated function that shares a field's name isn't taken for it. */
const isClipboardWrite = (n: ts.Node, wrappers: Set<string>): n is ts.CallExpression =>
  isDirectWrite(n) ||
  (ts.isCallExpression(n) &&
    (ts.isIdentifier(n.expression)
      ? wrappers.has(n.expression.text)
      : ts.isPropertyAccessExpression(n.expression) && wrappers.has(`.${n.expression.name.text}`)));

/** Names given to an arrow function that is only a clipboard write, a field's with a leading dot:
 *  `copy: (t) => navigator.clipboard.writeText(t)` is `.copy`. */
export function clipboardWrappers(source: string): string[] {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isPropertyAssignment(n) || ts.isVariableDeclaration(n)) && n.initializer && ts.isArrowFunction(n.initializer) && isDirectWrite(n.initializer.body)) {
      const name = ts.isIdentifier(n.name) || ts.isStringLiteral(n.name) ? n.name.text : n.name.getText();
      out.push(ts.isPropertyAssignment(n) ? `.${name}` : name);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The name a reader would look the code up by: the nearest named function, method or const. */
function nameOf(n: ts.Node): string {
  for (let at: ts.Node | undefined = n; at; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) return at.name.getText();
    if (ts.isVariableDeclaration(at) || ts.isPropertyAssignment(at)) return at.name.getText();
  }
  return "(top level)";
}

/** Why the write can't be part of the click that started it, or null when it can. */
function late(write: ts.CallExpression): string | null {
  let fn: ts.Node | undefined = write.parent;
  while (fn && !isFunction(fn)) fn = fn.parent;
  if (!fn) return null;
  const call = fn.parent;
  if (
    call &&
    ts.isCallExpression(call) &&
    call.arguments.includes(fn as ts.Expression) &&
    ts.isPropertyAccessExpression(call.expression) &&
    /^(then|catch|finally)$/.test(call.expression.name.text)
  ) {
    return `in a .${call.expression.name.text} callback`;
  }
  if (call && ts.isCallExpression(call) && call.arguments.includes(fn as ts.Expression) && /^(setTimeout|setInterval|requestAnimationFrame)$/.test(call.expression.getText().replace(/^window\./, ""))) {
    return `in a ${call.expression.getText()} callback`;
  }
  let why: string | null = null;
  const visit = (n: ts.Node) => {
    if (why || n.getStart() >= write.getEnd() || (n !== fn && isFunction(n))) return;
    // An await around the write itself waits on it once it has started.
    const around = n.getStart() <= write.getStart() && n.getEnd() >= write.getEnd();
    if (!around && (ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier))) {
      const line = n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;
      why = `after the await on line ${line}`;
      return;
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(fn, visit);
  return why;
}

/** Each clipboard write in `source` that runs after the click is over, as "name: why (line)". */
export function lateWrites(source: string, file = "x.ts", wrappers = new Set<string>()): { name: string; why: string; line: number }[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: { name: string; why: string; line: number }[] = [];
  const visit = (n: ts.Node) => {
    if (isClipboardWrite(n, wrappers)) {
      const why = late(n);
      if (why) out.push({ name: nameOf(n), why, line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1 });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(path);
    return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name) ? [path] : [];
  });
}

describe("clipboard writes stay inside the click", () => {
  it("finds a write after an await, an awaited argument and a .then callback", () => {
    const found = lateWrites(`
      async function a() { await load(); await navigator.clipboard.writeText("x"); }
      const b = async () => { await navigator.clipboard.writeText(await call("link")); };
      function c(p: Promise<string>) { void p.then((t) => navigator.clipboard.writeText(t)); }
      async function d() { for await (const x of xs) {} navigator.clipboard.write([]); }
      function e(t: string) { setTimeout(() => navigator.clipboard.writeText(t), 0); }
    `);
    expect(found.map((f) => [f.name, f.why])).toEqual([
      ["a", "after the await on line 2"],
      ["b", "after the await on line 3"],
      ["c", "in a .then callback"],
      ["d", "after the await on line 5"],
      ["e", "in a setTimeout callback"],
    ]);
  });

  it("follows a wrapper that is only a clipboard write, wherever it is called", () => {
    const wrappers = new Set(clipboardWrappers(`const deps = { call, copy: (t: string) => navigator.clipboard.writeText(t), toast };`));
    expect([...wrappers]).toEqual([".copy"]);
    const found = lateWrites(
      `
      async function open(deps: Deps) { await deps.call("x"); await deps.copy("y"); }
      async function snippet() { await load(); copy("text", "Copy code"); }
      async function now(deps: Deps) { await deps.copy("y"); await deps.call("x"); }
      async function more() { await load(); put("a"); o.quoted("b"); }
      `,
      "x.ts",
      new Set([...wrappers, ...clipboardWrappers(`const put = (t: string) => navigator.clipboard.writeText(t); const o = { "quoted": (t: string) => navigator.clipboard.writeText(t) };`)]),
    );
    expect(found.map((f) => [f.name, f.why])).toEqual([
      ["open", "after the await on line 2"],
      ["more", "after the await on line 5"],
      ["more", "after the await on line 5"],
    ]);
  });

  it("leaves a write that starts before any await, including one awaited itself", () => {
    expect(
      lateWrites(`
        async function a(t: string) { await navigator.clipboard.writeText(t); await after(); }
        async function b(p: Promise<string>) {
          const w = navigator.clipboard.write([new ClipboardItem({ "text/plain": p.then((t) => new Blob([t])) })]);
          await w;
        }
        function c(t: string) { void navigator.clipboard.writeText(t).then(() => done()); }
        async function d() { const later = async () => { await x(); }; await navigator.clipboard.writeText("y"); }
      `),
    ).toEqual([]);
  });

  it("holds in the app's source, apart from the writes already tracked", () => {
    const files = sources(SRC).map((path) => ({ file: relative(SRC, path), text: readFileSync(path, "utf8") }));
    const wrappers = new Set(files.flatMap((f) => clipboardWrappers(f.text)));
    const found = files.flatMap(({ file, text }) => {
      return lateWrites(text, file, wrappers)
        .filter((w) => !KNOWN_LATE.has(`${file}:${w.name}`))
        .map((w) => `${file}:${w.line} ${w.name}: clipboard write ${w.why}`);
    });
    expect(found).toEqual([]);
  });
});
