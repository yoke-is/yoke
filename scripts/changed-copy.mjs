// Lists the text people see that changed between two releases, so whoever updates the docs knows
// which labels were renamed, added or removed, and in which source file:
//
//   node scripts/changed-copy.mjs v0.1.25 v0.1.26 [DOCS_FOLDER]
//
// With a docs folder (yoke-website's public/docs, say) it also lists where the old text still stands.
// It reads this repo's git objects and that folder, and writes and fetches nothing.
//
// It reads the strings in src/ and in the relay's pages, and leaves out the ones used as code: class
// names, ids, selectors, compared values, log text. It is a reading list, not a complete one. It misses:
//   - text from the Rust core, CSS, images and JSON, and from relay code that isn't a page
//   - labels that are one lowercase word, which look like code
//   - text under a key in CODE_KEYS (kind, type), or handed to a call in CODE_CALLS (get, remove, join)
//   - a label that changed only in which variable fills it (shown as "…")
//   - a rename whose old and new text aren't in the same edit: it shows as one removed, one added
// and text only an agent reads, or an error few people meet, can be in it.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const PAGES = /^src\/(?!.*(\.test\.ts|TestHelpers\.ts|Fixtures?\.ts|\.d\.ts)$)(?!agentPrompts|.*\/upstream\/).*\.ts$|^relay\/src\/(.*-client\.js|.*Page\.ts|join\.ts|sign-in\.(ts|html))$/;
const CODE_KEYS = /^(class|className|type|id|role|style|href|src|rel|for|kind|key|data-.*|aria-(?!label$|description$).*)$/;
const CODE_CALLS = /^(querySelector(All)?|closest|matches|getElementById|(add|remove)EventListener|remove|toggle|has|get|getAttribute|createElement(NS)?|call|RegExp|startsWith|endsWith|includes|indexOf|split|join|log|warn|debug)$/;
/** The arguments of the app's element helpers that are a tag or a class. */
const CODE_ARGS = { h: [0], el: [0, 1], img: [1], button: [2] };
/** CSS, a content security policy or a regular expression. */
const CODE_TEXT = /[{;]\s*[\w-]+:|-src '|\(\?/;
const COMPARES = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.InKeyword]);

/** Whether the string `node` is used as code, by what it is handed to. */
function isCode(node) {
  for (let n = node, p = n.parent; p && !ts.isBlock(p); n = p, p = n.parent) {
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isTypeNode(p) || ts.isElementAccessExpression(p) && p.argumentExpression === n || ts.isCaseClause(p) && p.expression === n) return true;
    if (ts.isBinaryExpression(p) && COMPARES.has(p.operatorToken.kind) || ts.isConditionalExpression(p) && p.condition === n) return true;
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && CODE_KEYS.test(p.left.name?.text)) return true;
    if (ts.isPropertyAssignment(p) && (p.name === n || CODE_KEYS.test(p.name.text))) return true;
    if (ts.isPropertyAccessExpression(p) && CODE_CALLS.test(p.name.text) && p.name.text !== "join") return true;
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== n) {
      const call = p.expression.name?.text ?? p.expression.text, i = p.arguments.indexOf(n);
      if (call === "setAttribute") return i === 0 || CODE_KEYS.test(p.arguments[0].text);
      return CODE_CALLS.test(call) || Object.hasOwn(CODE_ARGS, call) && CODE_ARGS[call].includes(i);
    }
  }
  return false;
}

/** The text a person could read in `source`, as { text, line }. */
export function copyIn(path, source) {
  const found = [];
  const add = (raw, line) => {
    const html = /<[a-z!/][^>]*>/i.test(raw);
    const blank = (s) => s.replace(/[^\n]/g, "");
    const parts = html ? raw.replace(/<(style|script)\b[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi, blank).split(/(<[^>]*>)/).flatMap((p) => (p.startsWith("<") ? [...p.split(/(?:title|aria-label|placeholder|alt)="([^"]*)"/)].map((s, i) => (i % 2 ? s : blank(s))) : [p])) : [raw];
    for (const part of parts) {
      const text = part.trim().replace(/\s+/g, " ");
      if (/[A-Za-z]{2}/.test(text) && !CODE_TEXT.test(text) && (/^[A-Z][a-z]/.test(text) || /[A-Za-z…] [A-Za-z…]/.test(text))) found.push({ text, line: line + part.slice(0, part.search(/\S/)).split("\n").length - 1 });
      line += part.split("\n").length - 1;
    }
  };
  if (path.endsWith(".html")) return add(source, 1), found;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const visit = (node) => {
    const text = ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((s) => `…${s.literal.text}`).join("") : null;
    if (text !== null && !isCode(node)) add(text, file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const words = (text) => new Set(text.toLowerCase().match(/[a-z']+/g));
const alike = (a, b) => { const x = words(a), y = words(b); return [...x].filter((w) => y.has(w)).length / Math.max(x.size, y.size); };

/** What changed from tag `from` to tag `to`, by file. `git` runs git and gives its output. */
export function changedCopy(git, from, to) {
  const paths = git(["diff", "--name-only", "--no-renames", "--end-of-options", from, to, "--", "src", "relay/src"]).split("\n").filter((p) => PAGES.test(p));
  const at = (tag, path) => (git(["ls-tree", "--end-of-options", tag, "--", path]) ? copyIn(path, git(["show", "--end-of-options", `${tag}:${path}`])) : []);
  const files = paths.map((path) => ({ path, old: at(from, path), now: at(to, path), renamed: [], added: [], removed: [] }));
  const all = (side) => new Set(files.flatMap((f) => f[side].map((c) => c.text)));
  const before = all("old"), after = all("now");
  for (const f of files) {
    for (const [, a, an = 1, b, bn = 1] of git(["diff", "-U0", "--no-renames", "--no-ext-diff", "--end-of-options", from, to, "--", f.path]).matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const within = (list, start, n) => [...new Set(list.filter((c) => c.line >= +start && c.line < +start + +n).map((c) => c.text))];
      const was = within(f.old, a, an), is = within(f.now, b, bn);
      const gone = was.filter((t) => !is.includes(t)), come = is.filter((t) => !was.includes(t));
      const pairs = gone.flatMap((o) => come.map((n) => [alike(o, n), o, n])).filter(([s]) => s >= 0.3).sort((x, y) => y[0] - x[0]);
      for (const [, o, n] of pairs) {
        if (!gone.includes(o) || !come.includes(n)) continue;
        f.renamed.push([o, n]);
        gone.splice(gone.indexOf(o), 1), come.splice(come.indexOf(n), 1);
      }
      // Text that only moved isn't a change to the docs.
      f.removed.push(...gone.filter((t) => !after.has(t)));
      f.added.push(...come.filter((t) => !before.has(t)));
    }
    for (const k of ["added", "removed"]) f[k] = [...new Set(f[k])];
  }
  return files.filter((f) => f.renamed.length + f.added.length + f.removed.length);
}

const pagesIn = (folder) => readdirSync(folder, { recursive: true }).filter((f) => /\.(html|md)$/.test(f)).sort();

/** Where `texts` stand in the folder's pages, across line breaks and tags, as "file:line: text".
 *  A text with a variable in it is looked up by its longest part, when that is three words or more. */
export function stillIn(folder, texts) {
  const phrases = [...new Set(texts.flatMap((t) => {
    const [part] = t.split("…").map((p) => p.replace(/^\W+|\W+$/g, "")).sort((a, b) => b.length - a.length);
    return /^[A-Z]\w{2}/.test(part) && (part.split(" ").length > 2 || !t.includes("…")) ? [part] : [];
  }))];
  return pagesIn(folder).flatMap((f) => {
    const page = readFileSync(join(folder, f), "utf8");
    return phrases.flatMap((p) => {
      const find = new RegExp(`(?<!\\w)${p.split(" ").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "(?:['’]|&#39;|&rsquo;)")).join("(?:\\s|<[^>]*>)+")}(?!\\w)`, "g");
      return [...page.matchAll(find)].map((m) => `${f}:${page.slice(0, m.index).split("\n").length}: ${p}`);
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [from, to, docs] = process.argv.slice(2);
  if (!to) { console.error("Usage: node scripts/changed-copy.mjs FROM_TAG TO_TAG [DOCS_FOLDER]"); process.exit(1); }
  if (docs !== undefined && !(statSync(docs, { throwIfNoEntry: false })?.isDirectory() && pagesIn(docs).length)) { console.error(`No docs pages (.html or .md) in "${docs}".`); process.exit(1); }
  const run = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
  const root = run(["rev-parse", "--show-toplevel"]).trim();
  const files = changedCopy((args) => run(args, root), from, to);
  const count = (k) => files.reduce((n, f) => n + f[k].length, 0);
  const short = (t) => (t.length > 120 ? `${t.slice(0, 120)} [cut]` : t);
  console.log(`${from} to ${to}: ${count("renamed")} renamed, ${count("added")} added, ${count("removed")} removed\n`);
  // Renames first: a big release adds hundreds of lines, which would bury them.
  for (const kind of ["renamed", "removed", "added"]) for (const f of files) {
    if (f[kind].length) console.log(f.path);
    for (const t of f[kind]) console.log(`  ${kind.padEnd(7)}  ${[t].flat().map(short).join("  →  ")}`);
  }
  if (docs) console.log(`\nOld text still in the docs:\n  ${stillIn(docs, files.flatMap((f) => [...f.renamed.map(([o]) => o), ...f.removed])).join("\n  ") || "none found"}`);
}
