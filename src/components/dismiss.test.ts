// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeX } from "./closeX";
import { dismissible, holdsUnsaved, keptField, leavable, leave, type Leaving } from "./dismiss";

const asked = () => document.querySelector<HTMLDialogElement>("dialog.confirm-dialog");
const answer = (yes: boolean) => asked()!.querySelector<HTMLButtonElement>(yes ? ".confirm-dialog-yes" : ".confirm-dialog-cancel")!.click();
const escape = (target: EventTarget = document.body, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e.defaultPrevented;
};
const type = (field: HTMLInputElement | HTMLTextAreaElement, words: string) => {
  field.dispatchEvent(new Event("beforeinput", { bubbles: true }));
  field.value = words;
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

/** A dialog on its shade, or a native one, holding `inside`. */
function layer(kind: "shade" | "native", way: Partial<Leaving> = {}, inside = '<input value="was"><p>words</p>') {
  const close = vi.fn(() => shade.remove());
  let shade: HTMLElement;
  if (kind === "native") {
    shade = document.createElement("dialog");
    shade.setAttribute("open", "");
    shade.innerHTML = inside;
  } else {
    shade = document.createElement("div");
    shade.innerHTML = `<div role="dialog" aria-modal="true">${inside}</div>`;
  }
  document.body.append(dismissible(shade, { close, ...way }));
  return { shade, close, field: shade.querySelector("input")!, words: shade.querySelector("p")! };
}

afterEach(() => document.body.replaceChildren());

describe.each(["shade", "native"] as const)("a dialog (%s)", (kind) => {
  it("closes on Escape, also from its own field, and on a click outside, but not one inside", () => {
    const first = layer(kind);
    first.words.click();
    expect(first.close).not.toHaveBeenCalled();
    expect(escape(first.field)).toBe(true);
    expect(first.close).toHaveBeenCalledOnce();
    const second = layer(kind);
    second.shade.click();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it("stays open when a text selection is dragged out of it or into it", () => {
    const { shade, close, words } = layer(kind);
    words.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    shade.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    shade.click();
    shade.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    words.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    shade.click();
    expect(close).not.toHaveBeenCalled();
    shade.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    shade.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    shade.click();
    expect(close).toHaveBeenCalledOnce();
  });

  it("asks before losing typed words, and Cancel keeps them", () => {
    const { shade, close, field } = layer(kind);
    type(field, "typed");
    escape(field);
    expect(asked()!.querySelector("h2")!.textContent).toBe("Discard what you typed?");
    answer(false);
    expect([close.mock.calls.length, field.value]).toEqual([0, "typed"]);
    shade.click();
    answer(true);
    expect(close).toHaveBeenCalledOnce();
  });
});

it("doesn't ask when the words are the ones it opened with, were taken away, or outlast it", () => {
  const leaves = (change: (field: HTMLInputElement) => void) => {
    const { close, field } = layer("shade");
    change(field);
    escape();
    return [close.mock.calls.length, asked()];
  };
  expect(leaves((f) => { type(f, "typed"); type(f, "was"); }), "put back").toEqual([1, null]);
  expect(leaves((f) => { type(f, "typed"); f.value = ""; }), "emptied by a save").toEqual([1, null]);
  expect(leaves((f) => type(f, "  ")), "blank").toEqual([1, null]);
  expect(leaves((f) => type(keptField(f), "typed")), "kept").toEqual([1, null]);
});

it("takes a form's own word for whether it holds unsaved words", () => {
  let unsaved = true;
  const { close, shade, field } = layer("shade");
  holdsUnsaved(shade.firstElementChild as HTMLElement, () => unsaved);
  escape();
  expect(asked()).not.toBeNull();
  answer(false);
  unsaved = false;
  type(field, "typed");
  escape();
  expect([close.mock.calls.length, asked()]).toEqual([1, null]);
});

it("only the dialog on top answers, one per press, and a held key closes no more", () => {
  const under = layer("shade");
  const over = layer("shade");
  escape();
  expect([over.close.mock.calls.length, under.close.mock.calls.length]).toEqual([1, 0]);
  expect(escape(document.body, { repeat: true })).toBe(true);
  expect(under.close).not.toHaveBeenCalled();
  escape();
  expect(under.close).toHaveBeenCalledOnce();
});

it("leaves Escape to what is open inside it, to an Ask window over it and to what already took it", () => {
  let open = true;
  const inner = vi.fn(() => open && !(open = false));
  const { close, field } = layer("shade", { inner, keepsEscape: (at) => at.matches("p") }, "<input><p></p><div class='yk-pop'><b></b></div>");
  const at = (q: string) => field.parentElement!.querySelector(q)!;
  expect([escape(at("p")), escape(at("b")), inner.mock.calls.length]).toEqual([false, false, 0]);
  const taken = (e: Event) => e.preventDefault();
  window.addEventListener("keydown", taken, { capture: true, once: true });
  escape();
  expect(inner).not.toHaveBeenCalled();
  escape();
  expect(close, "what was open inside closed first").not.toHaveBeenCalled();
  escape();
  expect(close).toHaveBeenCalledOnce();
});

it("does nothing on Discard once the dialog has gone some other way", () => {
  const { shade, close, field } = layer("shade");
  type(field, "typed");
  escape();
  shade.remove();
  answer(true);
  expect(close).not.toHaveBeenCalled();
});

it("a dialog's X asks as Escape does, and closes at once with nothing typed", () => {
  for (const kind of ["shade", "native"] as const) {
    const { shade, close, field } = layer(kind);
    const x = closeX();
    field.after(x);
    type(field, "typed");
    x.click();
    expect(asked()!.querySelector("h2")!.textContent).toBe("Discard what you typed?");
    answer(false);
    expect(shade.isConnected).toBe(true);
    x.click();
    answer(true);
    expect(close).toHaveBeenCalledOnce();
    const empty = layer(kind);
    const other = closeX();
    empty.field.after(other);
    other.click();
    expect([empty.close.mock.calls.length, asked()]).toEqual([1, null]);
  }
});

it("a leavable panel leaves only when told: not on a click outside, nor on the dialogs' Escape", () => {
  const close = vi.fn();
  const panel = document.body.appendChild(document.createElement("aside"));
  leavable(panel, { close });
  document.body.click();
  panel.click();
  expect(escape()).toBe(false);
  expect(close).not.toHaveBeenCalled();
  leave(panel);
  expect(close).toHaveBeenCalledOnce();
});

/** `source`'s parsed code, with what the lists below ask of it. */
function parse(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const all: ts.Node[] = [];
  const visit = (n: ts.Node) => { all.push(n); ts.forEachChild(n, visit); };
  visit(tree);
  const text = (n?: ts.Node) => (n && ts.isStringLiteralLike(n) ? n.text : undefined);
  const callee = (n: ts.CallExpression) => (ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText());
  const calls = all.filter(ts.isCallExpression);
  const value = (n: ts.Node, key: string) => all.filter(ts.isPropertyAssignment).find((p) => p.parent.parent === n && (text(p.name) ?? p.name.getText()) === key)?.initializer;
  const owner = (n: ts.Node): ts.Node => { let at = n.parent; while (at && !ts.isFunctionLike(at) && !ts.isSourceFile(at)) at = at.parent; return at; };
  const sees = (from: ts.Node, scope: ts.Node) => { for (let at: ts.Node | undefined = from; at; at = at.parent) if (at === scope) return true; return false; };
  /** The variable or property `n` names, by what it was given where `n` can see it. */
  const given = (n: ts.Node) => all.flatMap((d) =>
    ts.isVariableDeclaration(d) && d.initializer && d.name.getText() === n.getText() && sees(n, owner(d)) ? [d.initializer]
      : ts.isBinaryExpression(d) && d.operatorToken.kind === ts.SyntaxKind.EqualsToken && d.left.getText() === n.getText() && ts.isCallExpression(d.right) ? [d.right] : []);
  /** Those of `roots` that `n` is or holds. One inside another isn't the outer one's: it needs its own way out. */
  const holds = (n: ts.Node, roots: Set<ts.Node>, seen = new Set<ts.Node>()): Set<ts.Node> => {
    if (seen.has(n)) return seen;
    seen.add(n);
    if (roots.has(n)) return seen;
    if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) for (const g of given(n)) holds(g, roots, seen);
    // Only what is passed along: a handler that merely mentions a dialog doesn't hold it.
    if (!ts.isFunctionLike(n)) ts.forEachChild(n, (c) => void holds(c, roots, seen));
    return seen;
  };
  return { all, calls, text, callee, value, given, holds };
}

/** Every panel `source` puts beside a view, with whether Escape closes it: each sidePanel(), by its
 *  name, which always does; each <aside> made here, by its class; and what else closesOnEscape() is
 *  given, made in another file or not an <aside>. */
function panelsIn(file: string, source: string): { name: string; closes: boolean }[] {
  const { calls, text, callee, value, holds } = parse(file, source);
  const asides = calls.filter((n) => ["h", "createElement"].includes(callee(n)) && text(n.arguments[0]) === "aside");
  const roots = new Set<ts.Node>(asides);
  const closed = calls.filter((n) => callee(n) === "closesOnEscape").map((n) => ({ what: n.arguments[0].getText(), has: holds(n.arguments[0], roots) }));
  return [
    ...calls.filter((n) => callee(n) === "sidePanel").map((n) => ({ name: `${file}: side panel ${text(value(n, "name")) ?? "?"}`, closes: true })),
    ...asides.map((n) => ({ name: `${file}: ${value(n, "class")?.getText().replaceAll('"', "") ?? "no class"}`, closes: closed.some((c) => c.has.has(n)) })),
    ...closed.filter((c) => !asides.some((n) => c.has.has(n))).map((c) => ({ name: `${file}: given ${c.what}`, closes: true })),
  ];
}

const src = join(__dirname, "..");
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
  d.isDirectory() ? (d.name === "upstream" ? [] : files(join(dir, d.name))) : /(?<!\.test)\.tsx?$/.test(d.name) ? [join(dir, d.name)] : []);
/** What `find` sees in the whole app, by name, that closes or doesn't. */
const inApp = (find: (file: string, source: string) => { name: string; closes: boolean }[]) => {
  const found = files(src).flatMap((f) => find(relative(src, f), readFileSync(f, "utf8")));
  return (closes: boolean) => found.filter((d) => d.closes === closes).map((d) => d.name).sort();
};

/** Every place in `source` that makes a dialog over the window, named by its file and its class or, for
 *  modal(), what it is given, with whether a dismissible() call takes that same dialog or the shade
 *  around it. Read from the parsed code. A dialog made by writing markup as text isn't seen. */
function dialogsIn(file: string, source: string): { name: string; closes: boolean }[] {
  const { all, calls, text, callee, value, given, holds } = parse(file, source);
  const modals = all.filter(ts.isImportSpecifier).filter((n) => (n.propertyName ?? n.name).text === "modal" && /\/modal$/.test(text(n.parent.parent.parent.moduleSpecifier) ?? "")).map((n) => n.name.text);
  const made = calls.flatMap((n) => {
    const over = modals.includes(callee(n));
    const set = callee(n) === "setAttribute" && text(n.arguments[0]) === "aria-modal" && text(n.arguments[1]) !== "false";
    // modal(el) and el.setAttribute() make a dialog of `el`; h() and createElement() are the dialog.
    if (over || set) {
      const el = over ? n.arguments[0] : (n.expression as ts.PropertyAccessExpression).expression;
      return [{ name: `${over ? "modal of" : "aria-modal on"} ${el.getText()}`, roots: given(el) }];
    }
    const modal = value(n, "aria-modal");
    if (!(["h", "createElement"].includes(callee(n)) && text(n.arguments[0]) === "dialog") && !(callee(n) === "h" && modal && text(modal) !== "false")) return [];
    return [{ name: value(n, "class")?.getText().replaceAll('"', "") ?? "no class", roots: [n as ts.Expression] }];
  });
  const roots = new Set<ts.Node>(made.flatMap((d) => d.roots));
  const closed = calls.filter((n) => callee(n) === "dismissible").map((n) => holds(n.arguments[0], roots));
  return made.map((d) => ({ name: `${file}: ${d.name}`, closes: d.roots.some((r) => closed.some((c) => c.has(r))) }));
}

describe("the list of dialogs", () => {
  const shade = 'const el = h("div", { class: "one", "aria-modal": "true" }); const scrim = h("div", {}, el);';

  it("takes a dialog as closing only when dismissible is given that dialog or its shade", () => {
    expect(dialogsIn("a.ts", `function open() { ${shade} dismissible(scrim, { close }); }`)).toEqual([{ name: "a.ts: one", closes: true }]);
    expect(dialogsIn("a.ts", `function open() { ${shade} dismissible(other, { close: () => scrim.remove() }); }`)).toEqual([{ name: "a.ts: one", closes: false }]);
  });

  it("doesn't take the outer dialog's way out for one drawn inside it", () => {
    const nested = 'const ask = h("dialog", { class: "ask" }); const box = h("dialog", { class: "box" }, h("p", {}), ask); dismissible(box, { close });';
    expect(dialogsIn("a.ts", `function open() { ${nested} }`)).toEqual([{ name: "a.ts: ask", closes: false }, { name: "a.ts: box", closes: true }]);
    expect(dialogsIn("a.ts", `function open() { ${nested} dismissible(ask, { close }); }`).map((d) => d.closes)).toEqual([true, true]);
  });

  it("sees a second dialog in a file, and ones made by modal(), a dialog element or setAttribute", () => {
    expect(dialogsIn("a.ts", `import { modal as over } from "./modal";
      function open() { ${shade} dismissible(scrim, { close }); }
      function second() { const el = h("div", { class: "two", "aria-modal": "true" }); const scrim = h("div", {}, el); return scrim; }
      function third() { const box = h("div", {}); over(box); }
      function fourth() { const d = document.createElement("dialog"); d.showModal(); }
      function fifth() { const d = h("div", {}); d.setAttribute("aria-modal", "true"); }`)).toEqual([
      { name: "a.ts: one", closes: true },
      { name: "a.ts: two", closes: false },
      { name: "a.ts: modal of box", closes: false },
      { name: "a.ts: no class", closes: false },
      { name: "a.ts: aria-modal on d", closes: false },
    ]);
  });

  // dev/dialogsClose.check.mjs opens these in a browser and tries each way.
  it("every dialog in the app closes through dismissible, and each is on this list", () => {
    const names = inApp(dialogsIn);
    expect(names(false)).toEqual([
      // The question every other dialog asks through; it has the same two ways out.
      "components/confirmDialog.ts: look",
      // Fills the window, so nothing is outside it, and keeps its drawing when it closes.
      "components/inlineSketch.ts: aria-modal on this.root",
      // What modal() itself does; its callers are listed below.
      "components/modal.ts: aria-modal on el",
    ]);
    expect(names(true)).toEqual([
      "commandPalette.ts: command-palette",
      "components/allocation.ts: whats-new dialog alloc",
      "components/attachmentViewer.ts: v.pdf ? image-dialog viewer pdf : image-dialog viewer",
      "components/attachments.ts: whats-new dialog draw-dialog",
      "components/boardView.ts: project-registry",
      "components/dialogs.ts: whats-new dialog",
      "components/docLink.ts: modal of dialog",
      "components/inboxCard.ts: whats-new dialog hands inbox-card",
      "components/joinName.ts: join-name",
      "components/memoryStorage.ts: project-registry",
      "components/pageDeploy.ts: page-deploy-dialog",
      "components/pagePreview.ts: aria-modal on this.viewer",
      "components/pagePreview.ts: page-live-layer",
      "components/pastedPill.ts: modal of dialog",
      "components/releaseNotes.ts: demo-zoom",
      "components/remoteAccessHelp.ts: aria-modal on body",
      "components/reportProblem.ts: whats-new report",
      "components/secretShare.ts: secret-share-dialog",
      "components/secretShare.ts: secret-share-dialog",
      "components/shortClip.ts: whats-new short-clip",
      "components/versionLabel.ts: whats-new release-notes",
      "profile.ts: whats-new dialog signin edit-profile",
      "shortcuts.ts: whats-new shortcut-sheet",
      "signin.ts: whats-new dialog signin",
      "signin.ts: whats-new dialog signin account-confirm",
    ]);
  });
});

describe("the list of side panels", () => {
  it("sees each kind, and takes an <aside> as closing only when closesOnEscape is given that one", () => {
    expect(panelsIn("a.ts", `
      function one() { return sidePanel({ name: "one", title: "One", onClose }, body); }
      function two() { const el = h("aside", { class: "two" }); closesOnEscape(el, close); }
      function three() { const el = h("aside", { class: "three" }); return el; }
      function four(pane) { closesOnEscape(pane, close); }`)).toEqual([
      { name: "a.ts: side panel one", closes: true },
      { name: "a.ts: two", closes: true },
      { name: "a.ts: three", closes: false },
      { name: "a.ts: given pane", closes: true },
    ]);
  });

  // A click outside one is work in the view beside it, so it stays open then.
  it("every side panel in the app closes on Escape, and each is on this list", () => {
    const names = inApp(panelsIn);
    expect(names(false)).toEqual([
      // board.ts makes this one's way out: "given panel.el" below.
      "canvas/panel.ts: canvas-panel",
      // The agents list is part of the chat, folded away with its own button. In a narrow window it is a
      // pane, which main.ts closes: "given target" below.
      "components/agentsPanel.ts: panel",
      "components/agentsPanel.ts: panel",
      // A step card inside the enlarged demo, whose dialog closes it.
      "components/demoTour.ts: demo-step-card",
      // Notices across the web app's page.
      "guest.ts: web-invites",
      "guest.ts: web-join-return",
      "guest.ts: web-mac-banner",
    ]);
    expect(names(true)).toEqual([
      "board.ts: drawer",
      "board.ts: given panel.el",
      "components/agentChatLogPanel.ts: side panel agent-chat-log",
      "components/agentPanel.ts: side panel agent",
      "components/channelsPanel.ts: side panel channel-settings",
      "components/dmPanel.ts: side panel dm",
      "components/liveView.ts: given el",
      "components/memoryMap.ts: side panel memory",
      "components/personPanel.ts: side panel person",
      "components/shippedView.ts: side panel shipped",
      "components/sidePanel.ts: side-panel",
      "components/supportDmPanel.ts: side panel support-dm",
      "components/threadPanel.ts: side panel thread",
      "components/ticketPanel.ts: side panel ticket",
      "main.ts: given target",
    ]);
  });
});
