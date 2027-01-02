// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openViewer } from "./attachmentViewer";
import { docLink } from "./docLink";
import { appModals, modal } from "./modal";
import { pagePreview } from "./pagePreview";
import { pastedPill } from "./pastedPill";

const tab = (shiftKey = false) => {
  const e = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(e);
  return e;
};

function overlay() {
  const el = document.createElement("div");
  el.innerHTML = '<button id="a">A</button><button id="b" disabled>B</button><div hidden><button id="c">C</button></div>' +
    '<button id="e" tabindex="-1">E</button><fieldset disabled><button id="f">F</button></fieldset><div tabindex="0" id="d"></div>';
  document.body.append(el);
  return el;
}

afterEach(() => document.body.replaceChildren());

describe("modal", () => {
  it("marks the overlay modal and keeps Tab and Shift-Tab inside it, past disabled, hidden and untabbable controls", () => {
    const el = overlay();
    const release = modal(el);
    expect(el.getAttribute("role")).toBe("dialog");
    expect(el.getAttribute("aria-modal")).toBe("true");
    document.getElementById("a")!.focus();
    expect(tab().defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe("d");
    tab();
    expect(document.activeElement?.id).toBe("a");
    tab(true);
    expect(document.activeElement?.id).toBe("d");
    release();
    expect(el.hasAttribute("aria-modal")).toBe(false);
    expect(el.hasAttribute("role")).toBe(false);
    expect(tab().defaultPrevented).toBe(false);
  });

  it("answers Escape only while on top, so a dialog opened above it keeps its own keys", () => {
    const escape = vi.fn();
    const el = overlay();
    modal(el, { escape });
    const above = document.createElement("dialog");
    above.setAttribute("open", "");
    document.body.append(above);
    const first = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.dispatchEvent(first);
    expect(escape).not.toHaveBeenCalled();
    expect(first.defaultPrevented).toBe(false);
    above.remove();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(escape).toHaveBeenCalledTimes(1);
  });

  it("gives focus back to the opener on release, unless told not to or it left the page", () => {
    const from = document.createElement("button");
    document.body.append(from);
    modal(overlay(), { from })();
    expect(document.activeElement).toBe(from);
    document.body.focus();
    from.blur();
    modal(overlay(), { from })(false);
    expect(document.activeElement).not.toBe(from);
    from.remove();
    modal(overlay(), { from })();
    expect(document.activeElement).not.toBe(from);
  });
});

describe("a view opened from a row", () => {
  const PICTURE = "data:image/png;base64,YQ==";
  const button = (open: (el: HTMLElement) => void) => {
    const el = document.createElement("button");
    el.addEventListener("click", () => open(el));
    return el;
  };
  // Another page each time, as one that is live is kept when its row is drawn again.
  let pages = 0;
  const page = () => pagePreview({ kind: "page", id: `p${pages++}`, src: "https://example.test/", alt: "A page" }, { guest: false, running: () => true, open: async () => {}, frame: () => new Promise(() => {}) });
  const views: [string, () => HTMLElement, string, string, string][] = [
    ["a picture", () => button((el) => openViewer({ name: "A picture", picture: PICTURE }, el)), "button", ".image-dialog", "Close"],
    ["a picture whose button a redraw may replace", () => button((el) => openViewer({ name: "A picture", picture: PICTURE }, () => el)), "button", ".image-dialog", "Close"],
    ["a live page", page, ".page-load", ".page-live-layer", "Close preview"],
    ["a pasted text", () => pastedPill("words", 1, { asText: () => {} }), ".paste-open", ".paste-dialog", ""],
    ["a linked document", () => docLink("plan.md", ["the plan"], { call: () => new Promise(() => {}), project: "p", guest: false }), "a", ".doc-dialog", ""],
  ];
  it.each(views)("%s is the host's alone when the row is, and only then, and its Close stays", (_, make, opener, view, close) => {
    for (const mark of ["data-host-only", "data-other"]) {
      const row = document.body.appendChild(document.createElement("div"));
      row.setAttribute(mark, "");
      row.append(make());
      row.querySelector<HTMLElement>(opener)!.click();
      const shown = document.querySelector(view)!;
      expect(shown.hasAttribute("data-host-only")).toBe(mark === "data-host-only");
      const stays = [...shown.querySelectorAll<HTMLElement>("[data-stays]")];
      expect(stays.map((el) => el.textContent)).toEqual([close]);
      stays[0].click();
      document.body.replaceChildren();
    }
  });
});

it("ignores hidden editor dialogs when deciding whose keys to handle", () => {
  const el = overlay();
  const hidden = document.createElement('div');
  hidden.style.display = 'none';
  const picker = document.createElement('div');
  picker.setAttribute('aria-modal', 'true');
  hidden.append(picker);
  el.append(hidden);
  const escape = vi.fn();
  const release = modal(el, { escape });
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  expect(escape).toHaveBeenCalledOnce();
  release();
});

it("handles header and body keys around an editor's inline modal picker", () => {
  const el = overlay();
  const host = document.createElement("div");
  host.className = "canvas-host";
  const picker = document.createElement("div");
  picker.setAttribute("aria-modal", "true");
  const choice = document.createElement("button");
  picker.append(choice);
  host.append(picker);
  el.append(host);
  const escape = vi.fn();
  const release = modal(el, { escape, keepKey: e => host.contains(e.target as Node) });
  choice.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(escape).not.toHaveBeenCalled();
  el.querySelector("button")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(escape).toHaveBeenCalledOnce();
  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  document.body.dispatchEvent(tab);
  expect(tab.defaultPrevented).toBe(true);
  expect(el.contains(document.activeElement)).toBe(true);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(escape).toHaveBeenCalledTimes(2);
  release();
});

// As blankWhileRecording.css does, and as a window an editor keeps hidden.
const recording = () => {
  document.documentElement.setAttribute("data-blank-host-only", "");
  const style = document.createElement("style");
  style.textContent = "[data-blank-host-only] [data-host-only], [data-blank-host-only] [data-host-only] *, .put-away, .put-away * { visibility: hidden } [data-blank-host-only] [data-host-only] [data-stays] { visibility: visible }";
  document.body.append(style);
};
afterEach(() => document.documentElement.removeAttribute("data-blank-host-only"));

it("a window that a recording makes blank is open, with its keys and its Close, whatever opened it", () => {
  recording();
  const row = document.body.appendChild(document.createElement("div"));
  row.setAttribute("data-host-only", "");
  row.innerHTML = '<button>Open</button><div role="menu">Copy</div>';
  const el = document.createElement("div");
  el.innerHTML = "<button>Copy</button><button>Close</button>";
  document.body.append(el);
  const escape = vi.fn();
  const release = modal(el, { escape, from: row.querySelector("button"), close: el.querySelectorAll("button")[1] });
  const native = document.createElement("dialog");
  native.setAttribute("open", "");
  native.setAttribute("aria-modal", "true");
  native.setAttribute("data-host-only", "");
  expect(getComputedStyle(el).visibility).toBe("hidden");
  expect(appModals()).toEqual([el]);
  expect(appModals("[role=menu]")).toHaveLength(1);
  expect(tab().defaultPrevented).toBe(true);
  expect(document.activeElement?.textContent).toBe("Close");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(escape).toHaveBeenCalledOnce();
  release();
  document.body.append(native);
  expect(appModals()).toEqual([native]);
});

it("a window put away is closed, also in what a recording makes blank", () => {
  recording();
  for (const [around, own] of [["put-away", ""], ["", "put-away"]]) for (const mark of ["data-host-only", "data-other"]) {
    const outer = document.body.appendChild(document.createElement("div"));
    outer.className = around!;
    const el = outer.appendChild(document.createElement("div"));
    el.className = own!;
    el.setAttribute("aria-modal", "true");
    // Its own style can't be told from the recording's.
    if (around) el.setAttribute(mark, "");
    expect(appModals(), `${around} ${own} ${mark}`).toEqual([]);
  }
  for (const put of [(el: HTMLElement) => (el.style.display = "none"), (el: HTMLElement) => (el.hidden = true)]) {
    const el = document.body.appendChild(document.createElement("div"));
    el.setAttribute("data-host-only", "");
    put(el);
    el.innerHTML = '<div aria-modal="true"></div>';
    expect(appModals()).toEqual([]);
  }
});
