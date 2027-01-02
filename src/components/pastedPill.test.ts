// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../app", () => ({ call: vi.fn(), state: { role: "host", selected: "p" } }));

const LONG = Array.from({ length: 20 }, (_, i) => `Row ${i + 1}`).join("\n");
const MESSAGE = `Summarise this\n\n\`\`\`pasted\n${LONG}\n\`\`\`\n\n\`\`\`pasted\nsecond paste\n\`\`\``;

describe("a sent message's pastes", () => {
  beforeEach(() => document.body.replaceChildren());

  it("show as numbered pills after the words, never as code blocks", async () => {
    const { markdown } = await import("./markdownView");
    document.body.append(...markdown(MESSAGE, undefined, undefined, "p:m1"));
    expect(document.querySelector("p")!.textContent).toBe("Summarise this");
    expect(document.querySelector(".code-block")).toBeNull();
    expect([...document.querySelectorAll(".paste-title")].map((t) => t.textContent)).toEqual(["Pasted text #1 · 20 lines", "Pasted text #2 · 1 line"]);
  });

  it("open in full, and Show as regular text keeps them open through a redraw until folded back", async () => {
    const { markdown } = await import("./markdownView");
    const draw = () => document.body.replaceChildren(...markdown(MESSAGE, undefined, undefined, "p:m2"));
    draw();
    document.querySelector<HTMLButtonElement>(".paste-open")!.click();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector(".paste-body")!.textContent).toBe(LONG);
    [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Show as regular text")!.click();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // The chat redraws all the time; what was opened stays open.
    draw();
    expect(document.querySelector(".paste-plain")!.textContent).toBe(LONG);
    expect(document.querySelectorAll(".paste-pill")).toHaveLength(1);
    document.querySelector<HTMLButtonElement>(".paste-fold")!.click();
    draw();
    expect(document.querySelector(".paste-plain")).toBeNull();
    expect(document.querySelectorAll(".paste-pill")).toHaveLength(2);
  });

  it("keep the keyboard on the button pressed, in its own copy of the message, when a redraw replaces it", async () => {
    const [{ markdown }, { h, keepingFocus }] = await Promise.all([import("./markdownView"), import("../dom")]);
    // An agent's question is in the chat and in the agent log, which draws it in a scope of its own.
    const copy = (cls: string, scope: string) => h("div", { class: cls }, ...markdown(MESSAGE, undefined, undefined, scope));
    const draw = () => keepingFocus(() => document.body.replaceChildren(copy("in-chat", "p:m5"), copy("in-log", "p:log:m5")));
    draw();
    for (const place of [".in-chat", ".in-log"]) {
      const second = () => document.querySelectorAll<HTMLElement>(`${place} .paste-sent`)[1];
      second().querySelector<HTMLButtonElement>(".paste-open")!.click();
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Show as regular text")!.click();
      const fold = second().querySelector<HTMLButtonElement>(".paste-fold")!;
      expect(document.activeElement).toBe(fold);
      draw();
      expect(fold.isConnected).toBe(false);
      expect(document.activeElement).toBe(second().querySelector(".paste-fold"));
      second().querySelector<HTMLButtonElement>(".paste-fold")!.click();
      draw();
      expect(document.activeElement).toBe(second().querySelector(".paste-open"));
    }
  });

  it("act on the copy a redraw put under the open dialog", async () => {
    const [{ markdown }, { h }] = await Promise.all([import("./markdownView"), import("../dom")]);
    const draw = () => document.body.querySelector("main")!.replaceChildren(...markdown(MESSAGE, undefined, undefined, "p:m6"));
    document.body.append(h("main"));
    draw();
    const second = () => document.querySelectorAll<HTMLElement>(".paste-sent")[1];
    const press = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!.click();
    const leave = { Escape: () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), Close: () => press("Close") };
    for (const [how, go] of Object.entries(leave)) {
      second().querySelector<HTMLButtonElement>(".paste-open")!.click();
      draw();
      go();
      expect(document.querySelector('[role="dialog"]'), how).toBeNull();
      expect(document.activeElement, how).toBe(second().querySelector(".paste-open"));
    }
    second().querySelector<HTMLButtonElement>(".paste-open")!.click();
    draw();
    press("Show as regular text");
    expect(second().querySelector(".paste-plain")?.textContent).toBe("second paste");
    expect(document.activeElement).toBe(second().querySelector(".paste-fold"));
  });

  it("opened again from another pill, leaves one dialog and Escape free for the rest of the window", async () => {
    const { markdown } = await import("./markdownView");
    document.body.append(...markdown(MESSAGE, undefined, undefined, "p:m3"));
    const pills = document.querySelectorAll<HTMLButtonElement>(".paste-open");
    pills[0].click();
    pills[1].click();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const later = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.dispatchEvent(later);
    expect(later.defaultPrevented).toBe(false);
  });

  it("without a message to belong to, open only where they were opened", async () => {
    const { markdown } = await import("./markdownView");
    const one = markdown(MESSAGE);
    const two = markdown(MESSAGE);
    document.body.append(...one, ...two);
    one.find((el) => el.querySelector(".paste-open"))!.querySelector<HTMLButtonElement>(".paste-open")!.click();
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Show as regular text")!.click();
    expect(document.querySelectorAll(".paste-plain")).toHaveLength(1);
    // A fresh drawing of the same text starts as pills.
    document.body.append(...markdown(MESSAGE));
    expect(document.querySelectorAll(".paste-plain")).toHaveLength(1);
  });
});
