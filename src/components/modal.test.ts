// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { modal } from "./modal";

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
