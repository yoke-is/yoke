import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Message and memory pills sit beside task and epic pills in the chat and in a task's panel; they have
// their height and type. jsdom draws no layout, so this reads the rules; dev/pillSizes.check.mjs measures
// the drawn pills, and dev/pillIcons.check.mjs where each pill's icon sits.

const css = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

/** The body of every rule whose selector list includes `selector` exactly. */
function bodies(sheet: string, selector: string): string[] {
  return [...sheet.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => m[1].split(/,(?![^(]*\))/).some((s) => s.trim() === selector))
    .map((m) => m[2]);
}

const decl = (body: string, prop: string) => body.match(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`))?.[1].trim();
const first = (sheet: string, selector: string, prop: string) => bodies(sheet, selector).map((b) => decl(b, prop)).find((v) => v !== undefined);

describe("message and task pills", () => {
  const styles = css("styles.css");
  const task = ".chip.bead-pill.task-id-pill";
  const msg = ":is(button, span).chip:is(.msg-pill, .mem-pill)";

  it.each(["font", "padding", "min-height", "box-sizing", "vertical-align", "border-radius"])("share %s", (prop) => {
    expect(first(styles, task, prop)).toBeDefined();
    expect(first(styles, msg, prop)).toBe(first(styles, task, prop));
  });

  it("leave the task pill's room between icon and label, the message icon half a pixel low", () => {
    expect(first(styles, ".task-id-pill .pill-open", "gap")).toBe("5px");
    expect(first(styles, msg, "gap")).toBe(first(styles, ".task-id-pill .pill-open", "gap"));
    expect(first(styles, ":is(button, span).chip.msg-pill > .icon", "transform")).toBe("translateY(0.5px)");
  });

  it("keep their box on the board and in the panel", () => {
    const board = css("board.css");
    for (const sel of [".board-view .chip", ".board-view .drawer .chip"]) expect(board).toContain(`${sel}:not(:where(.task-id-pill, .msg-pill, .mem-pill))`);
    // A discussion line's message pill keeps the chat's box: no rule naming it, however spelled, sets one.
    const rules = [...board.matchAll(/([^{}]*\.discussion-line[^{}]*\.msg-pill[^{}]*)\{([^}]*)\}/g)];
    for (const [, selector, body] of rules) {
      for (const prop of ["font", "font-size", "padding", "border", "border-radius", "line-height", "height"]) expect(decl(body, prop), `${selector.trim()} sets ${prop}`).toBeUndefined();
    }
  });
});
