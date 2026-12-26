// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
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
