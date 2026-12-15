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
});
