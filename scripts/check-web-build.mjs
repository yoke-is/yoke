import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { WEB_ORIGINS } from "../web/worker.mjs";

const connectOrigins = new Set(Object.values(WEB_ORIGINS).flatMap(({ relay, issuer }) =>
  [relay, relay.replace(/^https:/, "wss:"), issuer]));
// XML namespaces and exact documentation/navigation strings. These are not connection targets.
const references = new Set([
  "http://www.w3.org/1998/Math/MathML",
  "http://www.w3.org/1999/xhtml",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/2000/xmlns/",
  "http://www.w3.org/XML/1998/namespace",
  "https://developer.1password.com/docs/cli/get-started/",
  "https://example.com",
  "https://github.com/",
  "https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg",
  "https://man.openbsd.org/ssh-keygen",
  "https://sparkle.ai",
  "https://www.facebook.com/post/create",
  "https://www.linkedin.com/feed/?shareActive=true",
  "https://x.com/intent/tweet",
  // Error messages, credits and help links retained by bundled dependencies.
  "http://bellard.org/jslinux/",
  "http://docs.excalidraw.com/docs/@excalidraw/excalidraw/faq#turning-off-aggresive-block-fingerprinting-in-brave-browser",
  "https://chevrotain.io/docs/FAQ.html#NUMERICAL_SUFFIXES",
  "https://chevrotain.io/docs/changes/BREAKING_CHANGES.html#_4-0-0",
  "https://chevrotain.io/docs/changes/BREAKING_CHANGES.html#_6-0-0",
  "https://chevrotain.io/docs/guide/internals.html#grammar-recording",
  ...["AMBIGUOUS_ALTERNATIVES", "COMMON_PREFIX", "IGNORING_AMBIGUITIES"].map(
    (topic) => `https://chevrotain.io/docs/guide/resolving_grammar_errors.html#${topic}`),
  ...["ANCHORS", "COMPLEMENT", "CUSTOM_LINE_BREAK", "CUSTOM_OPTIMIZE", "IDENTIFY_TERMINATOR", "LINE_BREAKS", "MISSING_LINE_TERM_CHARS", "REGEXP_PARSING", "UNICODE_OPTIMIZE", "UNREACHABLE"].map(
    (topic) => `https://chevrotain.io/docs/guide/resolving_lexer_errors.html#${topic}`),
  "https://discord.gg/UexuTaE",
  "https://docs.excalidraw.com",
  "https://en.wikipedia.org/wiki/LL_parser#Left_factoring",
  "https://github.com/chevrotain/chevrotain/issues",
  "https://github.com/chevrotain/chevrotain/issues/564#issuecomment-349062346",
  "https://github.com/chjj/term.js",
  "https://github.com/excalidraw/excalidraw",
  "https://github.com/excalidraw/excalidraw-libraries#guidelines",
  "https://github.com/excalidraw/excalidraw-libraries/blob/main/LICENSE",
  "https://github.com/excalidraw/excalidraw/issues",
  "https://github.com/excalidraw/excalidraw/issues/new",
  "https://github.com/markedjs/marked",
  "https://github.com/mermaid-js/mermaid/issues",
  "https://github.com/mermaid-js/mermaid/releases/tag/v11.0.0",
  "https://github.com/phosphor-icons/core/blob/3370cb1bc0a31ef3610367f3bd985462c2e201ea/assets/regular/export.svg",
  "https://github.com/pmndrs/jotai/discussions/2044",
  "https://github.com/pmndrs/zustand/discussions/1937",
  "https://github.com/tabler/tabler-icons/blob/652b8a72d96705a6f975cef1ba1552953af001aa/icons/outline/help-square.svg",
  "https://github.com/tabler/tabler-icons/blob/652b8a72d96705a6f975cef1ba1552953af001aa/icons/outline/hexagons.svg",
  "https://github.com/tabler/tabler-icons/blob/8274fc637765c4219ff3c33bbba3a316d6fd7a3c/icons/outline/sketching.svg",
  "https://github.com/tailwindlabs/heroicons/blob/71b15b9e72e0211c5dbb28fb75f280deedaec28d/optimized/outline/light-bulb.svg",
  "https://github.com/tailwindlabs/heroicons/blob/ad0ad1f6d51bd64dcd67e363d2b2833a8de25154/optimized/24/outline/chat-bubble-left.svg",
  "https://github.com/yjs/yjs/issues/438",
  "https://langium.org/docs/reference/configuration-services/#resolving-cyclic-dependencies",
  "https://mermaid.js.org/syntax/classDiagram.html",
  "https://mermaid.js.org/syntax/flowchart.html",
  "https://mermaid.js.org/syntax/sequenceDiagram.html",
  "https://plus.excalidraw.com/blog",
  "https://react.dev/errors/",
  "https://x.com/excalidraw",
  "https://youtube.com/@excalidraw",
]);

function files(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? files(path) : entry.isFile() ? [path] : [];
  });
}

function contents(path, visit) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const walk = (node) => {
    visit(node, source);
    ts.forEachChild(node, walk);
  };
  walk(source);
}

const codeFile = /\.[cm]?[jt]sx?$/;
const testFile = /\.(?:spec|test)\.[cm]?[jt]sx?$/;

export function sinkErrors(src) {
  const errors = [];
  const approved = join(src, "trustedMarkup.ts");
  for (const path of files(src)) {
    if (path === approved || !codeFile.test(path) || testFile.test(path)) continue;
    contents(path, (node, source) => {
      const member = ts.isPropertyAccessExpression(node) ? node.name.text
        : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text
        : null;
      const writing = node.parent && ts.isBinaryExpression(node.parent) && node.parent.left === node
        && node.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
        && node.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
      const srcdoc = member === "setAttribute" && ts.isCallExpression(node.parent) && node.parent.expression === node
        && node.parent.arguments[0] && ts.isStringLiteral(node.parent.arguments[0]) && node.parent.arguments[0].text.toLowerCase() === "srcdoc";
      const found = ["insertAdjacentHTML", "createContextualFragment", "parseFromString"].includes(member)
        || member === "write" && /(?:^|\.)document$/.test(node.expression.getText(source))
        || ["innerHTML", "outerHTML", "srcdoc", "srcDoc"].includes(member) && writing
        || ts.isIdentifier(node) && ["DOMParser", "dangerouslySetInnerHTML"].includes(node.text)
        || ts.isStringLiteral(node) && node.text === "dangerouslySetInnerHTML"
        || srcdoc;
      if (found) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        errors.push(`${path}:${line}: DOM markup sink ${member ?? node.getText(source)}`);
      }
    });
  }
  return errors;
}

// A known help URL can appear in text or navigation. It still must not be passed to a
// browser connection API, and explicit URLs always use the Worker's origin list.
function connects(node) {
  const argument = ts.isTemplateHead(node) ? node.parent : node;
  const parent = argument.parent;
  if (!parent || (!ts.isCallExpression(parent) && !ts.isNewExpression(parent))) return false;
  const callee = parent.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
  return parent.arguments?.includes(argument) && ["fetch", "WebSocket", "EventSource", "importScripts"].includes(name);
}

export function originErrors(dist) {
  const errors = new Set();
  for (const path of files(dist)) {
    const check = (value, network = false) => {
      const text = /^\/\/[a-z0-9\[]/i.test(value) ? `https:${value}` : value;
      for (const match of text.matchAll(/(?:https?|wss?):\/\/[a-z0-9\[][^\s"'\x60<>{}\\]*/gi)) {
        const reference = match[0].replace(/[),.;!]+$/, "");
        if (!network && references.has(reference)) continue;
        const url = URL.canParse(reference) ? new URL(reference) : null;
        if (url && !url.username && !url.password && connectOrigins.has(url.origin)) continue;
        errors.add(`${path}: outside the web origin list: ${url?.origin ?? "invalid absolute URL"}`);
      }
    };
    if (codeFile.test(path)) {
      // Comment text and regex matchers are not URL values. Read decoded JS strings and templates.
      contents(path, (node) => {
        if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) check(node.text, connects(node));
      });
    } else if ([".html", ".css", ".svg"].includes(extname(path))) {
      check(readFileSync(path, "utf8"));
    }
  }
  return [...errors];
}

/** Unicode's license asks for its notice with every copy of its data: here, the emoji names. */
export function noticeErrors(dist) {
  const named = files(dist).some((path) => codeFile.test(path) && readFileSync(path, "utf8").includes("smiling face with open mouth and cold sweat"));
  if (!named) return [];
  return ["NOTICE-unicode.txt", "LICENSES/Unicode-3.0.txt"]
    .filter((name) => !existsSync(join(dist, name)))
    .map((name) => `${dist}: has Unicode's emoji names without ${name}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [dist = "dist-web", src = "src"] = process.argv.slice(2);
  const errors = [...originErrors(dist), ...noticeErrors(dist), ...sinkErrors(src)];
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Web origin, notice and DOM sink checks passed.");
  }
}
