import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The sidebar's controls share one hover: a slightly darker shade of the sidebar. A white fill reads
// as a stray bar against the warm grey, and a row with no hover reads as dead.

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The background the last rule naming `selector` sets, as the cascade would leave it. */
function background(selector: string): string | undefined {
  let found: string | undefined;
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(",").map((s) => s.trim()).includes(selector)) continue;
    found = m[2].match(/(?:^|[;\s])background\s*:\s*([^;]+)/)?.[1].trim() ?? found;
  }
  return found;
}

function luminance(name: string): number {
  const hex = css.match(new RegExp(`--${name}:\\s*#([0-9a-f]{6})`, "i"))![1];
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe("sidebar hover", () => {
  it.each([".side .account-row:hover", '.side .account-row[aria-expanded="true"]', ".side .account-more:hover", ".side .add:hover", ".side .add-proj:hover", ".proj:hover"])(
    "%s uses the sidebar hover shade",
    (selector) => {
      expect(background(selector)).toBe("var(--side-hover)");
    },
  );

  it("the hover shade sits between the sidebar and the selected row", () => {
    expect(luminance("side-hover")).toBeLessThan(luminance("side"));
    expect(luminance("side-hover")).toBeGreaterThan(luminance("side-sel"));
  });
});

const agentsCss = readFileSync(new URL("./agents.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Every declaration of `prop` in `sheet`'s rules whose selector list includes `selector`, in order. */
function declared(selector: string, prop: string, sheet = css): string[] {
  const out: string[] = [];
  for (const m of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(",").map((s) => s.trim()).includes(selector)) continue;
    const v = m[2].match(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`))?.[1].trim();
    if (v) out.push(v);
  }
  return out;
}

const px = (v: string | undefined) => Number(v?.match(/^(-?\d+(?:\.\d+)?)px$/)?.[1] ?? NaN);

describe("agent conversation rows", () => {
  // A button is only as wide as its words unless told otherwise: a long project name and its count
  // ran out of a narrow sidebar and over the chat.
  it("fill the sidebar, so a long name shortens and its count stays whole", () => {
    expect(declared(".side .agent-talk .add", "width").at(-1)).toBe("100%");
    expect(declared(".side .agent-talk .unread-badge", "flex").at(-1)).toBe("none");
  });

  it("mark the open conversation as the selected project is marked", () => {
    expect(background('.side .add[aria-current="true"]')).toBe(background('.proj[aria-current="true"]'));
  });

  it("scroll with the projects, their own heading staying above them", () => {
    expect(declared(".side-lists", "overflow")).toEqual(["auto"]);
    expect(declared(".projects", "overflow")).toEqual([]);
    expect(declared(".side .side-group .side-head", "position")).toEqual(["sticky"]);
  });
});

describe("project row badge", () => {
  // The trash button appears on hover. A badge that moved to make room would put Remove project
  // where the pointer was aiming at the badge.
  it("stays put when the row is hovered", () => {
    const moved = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
      (m) => /:hover[^,]*\.alloc-badge/.test(m[1]) && /(?:^|[;\s])(right|left|top|transform|margin[a-z-]*)\s*:/.test(m[2]),
    );
    expect(moved.map((m) => m[1].trim())).toEqual([]);
  });

  it("rests clear of the trash button's slot", () => {
    const badgeRight = px(declared(".projects li > .alloc-badge", "right").at(-1));
    const trashRight = px(declared(".projects li > .trash", "right", agentsCss).at(-1));
    const trashWidth = px(declared(".trash", "width", agentsCss).at(-1));
    expect(badgeRight).toBeGreaterThanOrEqual(trashRight + trashWidth);
  });
});
