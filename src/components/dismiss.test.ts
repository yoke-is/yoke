// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dismissible, holdsUnsaved, keptField, type Leaving } from "./dismiss";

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

// Every file that puts a dialog over the window, so a new one can't be added without both ways out.
// dev/dialogsClose.check.mjs opens them in a browser and tries each way.
it("every dialog in the app closes through dismissible", () => {
  const src = join(__dirname, "..");
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") && !d.name.endsWith(".test.ts") ? [join(dir, d.name)] : []);
  const dialogs = files(src).filter((f) => /"aria-modal": "true"|"aria-modal", "true"|\.showModal\(\)/.test(readFileSync(f, "utf8")));
  const own = dialogs.filter((f) => !/\bdismissible\(/.test(readFileSync(f, "utf8"))).map((f) => relative(src, f)).sort();
  expect(own).toEqual([
    // The question every other dialog asks through; it has the same two ways out.
    "components/confirmDialog.ts",
    // Fills the window, so nothing is outside it, and keeps its drawing when it closes.
    "components/inlineSketch.ts",
    // The role itself, for docLink.ts and pastedPill.ts, which are dismissible.
    "components/modal.ts",
  ]);
  expect(dialogs.map((f) => relative(src, f)).filter((f) => !own.includes(f)).sort()).toEqual([
    "commandPalette.ts",
    "components/allocation.ts",
    "components/attachmentViewer.ts",
    "components/attachments.ts",
    "components/boardView.ts",
    "components/dialogs.ts",
    "components/inboxCard.ts",
    "components/joinName.ts",
    "components/memoryStorage.ts",
    "components/pageDeploy.ts",
    "components/pagePreview.ts",
    "components/releaseNotes.ts",
    "components/remoteAccessHelp.ts",
    "components/reportProblem.ts",
    "components/secretShare.ts",
    "components/shortClip.ts",
    "components/versionLabel.ts",
    "profile.ts",
    "shortcuts.ts",
    "signin.ts",
  ]);
});
