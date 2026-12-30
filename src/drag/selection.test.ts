// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import type { YokeContext } from "../context";
import { contextBlock, describe as describeSelection, intersects, isDrag, mayStartDrag, parseContextBlock, pick, pressOnText, rectOf, selectionFor, selectionTag, startsAsk, textUnder } from "./selection";

const bead: YokeContext = { kind: "bead", id: "yoke-7k2.6", title: "Scale the countdown", status: "open", column: "backlog", epic: "Voice composer", assignee: null };
const add: YokeContext = { kind: "control", purpose: "Add a project to Yoke" };
const view: YokeContext = { kind: "view", view: "board", project: "Yoke" };

describe("the gesture", () => {
  it("is a click up to 6 px of travel and a drag past it", () => {
    expect(isDrag({ x: 0, y: 0 }, { x: 6, y: 0 })).toBe(false);
    expect(isDrag({ x: 0, y: 0 }, { x: 4, y: 4 })).toBe(false);
    expect(isDrag({ x: 0, y: 0 }, { x: 5, y: 5 })).toBe(true);
  });
  it("draws the same rectangle whichever way it's dragged", () => {
    const r = { left: 10, top: 20, right: 50, bottom: 80 };
    expect(rectOf({ x: 10, y: 20 }, { x: 50, y: 80 })).toEqual(r);
    expect(rectOf({ x: 50, y: 80 }, { x: 10, y: 20 })).toEqual(r);
  });
  it("counts overlap and touching edges, not near misses", () => {
    const a = { left: 0, top: 0, right: 10, bottom: 10 };
    expect(intersects(a, { left: 5, top: 5, right: 20, bottom: 20 })).toBe(true);
    expect(intersects(a, { left: 10, top: 0, right: 20, bottom: 10 })).toBe(true);
    expect(intersects(a, { left: 11, top: 0, right: 20, bottom: 10 })).toBe(false);
  });
});

describe("picking what was selected", () => {
  const sel = { left: 100, top: 100, right: 200, bottom: 150 };
  const at = (left: number, top: number, w = 50, h = 20) => ({ left, top, right: left + w, bottom: top + h });
  it("keeps covered elements in order, without hidden ones or repeats", () => {
    const got = pick(
      [
        { rect: { left: 0, top: 0, right: 1000, bottom: 800 }, ctx: view },
        { rect: at(120, 110), ctx: bead },
        { rect: at(400, 110), ctx: add },
        { rect: at(130, 120, 0, 0), ctx: add },
        { rect: at(140, 130), ctx: { ...bead } },
      ],
      sel,
    );
    expect(got).toEqual([view, bead]);
  });
  it("stops at the cap", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ rect: at(110, 110), ctx: { kind: "control", purpose: `b${i}` } as YokeContext }));
    expect(pick(many, sel, 3)).toHaveLength(3);
  });
});

describe("the context block", () => {
  it("says what it is and lists one element per line", () => {
    expect(contextBlock([bead, add], "Project “Yoke”, board view")).toBe(
      [
        "[Selected in Yoke]",
        "Project “Yoke”, board view: the user dragged a box over part of the Yoke window and is asking about what it covers.",
        "Each line below is one element under the box, as Yoke describes it (no screenshot):",
        JSON.stringify(bead),
        JSON.stringify(add),
        "[End of selection]",
      ].join("\n"),
    );
  });
  it("reads back to the same elements", () => {
    expect(parseContextBlock(contextBlock([bead, add], "x"))).toEqual([bead, add]);
  });
  it("reads nothing from text that isn't a block", () => {
    expect(parseContextBlock(undefined)).toEqual([]);
    expect(parseContextBlock('{"kind":"view"}')).toEqual([]);
  });
});

describe("the tag", () => {
  it("names the most specific elements first and counts the rest", () => {
    expect(selectionTag([view, add, bead])).toBe("yoke-7k2.6 Scale the countdown · Add a project to Yoke +1 more");
    expect(selectionTag([add])).toBe("Add a project to Yoke");
    expect(selectionTag([])).toBe("nothing with a description");
  });
  it("shortens long text", () => {
    const msg: YokeContext = { kind: "chat-message", project: "Yoke", id: "m", from: "me", to: "AD", text: "a ".repeat(60) };
    expect(describeSelection(msg).length).toBeLessThanOrEqual(38);
  });
});

describe("mayStartDrag", () => {
  const press = { button: 0, altKey: false, metaKey: false, ctrlKey: false };
  it("starts on a plain primary press", () => {
    expect(mayStartDrag(press)).toBe(true);
  });
  it("starts with ⌥ held, which forces it", () => {
    const alt = { ...press, altKey: true };
    expect(mayStartDrag(alt)).toBe(true);
  });
  it("leaves ⌘, ⌃ and other buttons to the browser", () => {
    expect(mayStartDrag({ ...press, metaKey: true })).toBe(false);
    expect(mayStartDrag({ ...press, ctrlKey: true })).toBe(false);
    expect(mayStartDrag({ ...press, button: 2 })).toBe(false);
  });
});

describe("startsAsk: the cursor decides", () => {
  document.body.innerHTML = `<div class="lane"><p class="empty">Nothing here</p><button class="card" data-drag><p class="t">Card</p></button></div><div class="pane-handle"></div><textarea></textarea><div class="yk-pop"><button>Send</button></div>`;
  const at = (sel: string) => document.querySelector(sel)!;
  it("moves a draggable card or pane edge (grab hand), and starts drag-to-ask on empty space or text", () => {
    expect(startsAsk(at(".card .t"), false)).toBe(false);
    expect(startsAsk(at(".pane-handle"), false)).toBe(false);
    expect(startsAsk(at(".empty"), false)).toBe(true);
    expect(startsAsk(at(".lane"), false)).toBe(true);
  });
  it("starts drag-to-ask on cards with ⌥ held, but leaves resize handles, text fields and the popover alone", () => {
    expect(startsAsk(at(".card .t"), true)).toBe(true);
    expect(startsAsk(at(".pane-handle"), true)).toBe(false);
    expect(startsAsk(at("textarea"), true)).toBe(false);
    expect(startsAsk(at(".yk-pop button"), true)).toBe(false);
  });
  it("leaves the canvas to its editor, ⌥ or not: a drag there draws or selects shapes", () => {
    document.body.insertAdjacentHTML("beforeend", `<aside class="canvas-panel"><div class="canvas-host"><div class="excalidraw"><canvas class="interactive"></canvas></div></div></aside>`);
    expect(startsAsk(at(".canvas-host canvas"), false)).toBe(false);
    expect(startsAsk(at(".canvas-host canvas"), true)).toBe(false);
  });
});

describe("text keeps its own selection", () => {
  it("leaves a press on text (the I-beam) to the browser, unless ⌥ is held", () => {
    document.body.innerHTML = `<div class="msg"><p>Reply text</p></div>`;
    const p = document.querySelector("p")!;
    expect(startsAsk(p, false, true)).toBe(false);
    expect(startsAsk(p, true, true)).toBe(true);
    expect(startsAsk(p, false, false)).toBe(true);
  });

  it("finds text only where a line of it is under the pointer, and never on a control's label", () => {
    document.body.innerHTML = `<div class="msg"><p>Reply text</p><button>Send</button></div>`;
    const p = document.querySelector("p")!;
    const label = document.querySelector("button")!;
    // No layout here: the caret lands on whichever text node is asked about, and each
    // text node's one line covers x 0-100, y 0-20.
    let node: Node = p.firstChild!;
    const caret = vi.fn(() => ({ startContainer: node }) as unknown as Range);
    Object.assign(document, { caretRangeFromPoint: caret });
    const rects = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([{ left: 0, top: 0, right: 100, bottom: 20 }] as unknown as DOMRectList);
    expect(pressOnText(p, 40, 10)).toBe(true);
    // The caret snaps to the nearest text from empty space below it: with ⌥, still not text.
    expect(pressOnText(p, 40, 10, true)).toBe(true);
    expect(pressOnText(p, 40, 60, true)).toBe(false);
    node = label.firstChild!;
    expect(pressOnText(label, 10, 10)).toBe(false);
    rects.mockRestore();
    delete (document as { caretRangeFromPoint?: unknown }).caretRangeFromPoint;
  });
});

describe("a press beside words", () => {
  const press = (html: string, sel: string, altKey = false) => {
    document.body.innerHTML = html;
    return pressOnText(document.querySelector(sel)!, 500, 500, altKey);
  };
  it("selects text anywhere in an element that holds some, unless ⌥ is held", () => {
    for (const [html, sel] of [
      [`<p>One line</p>`, "p"],
      [`<p><strong style="display: inline">Bold</strong></p>`, "p"],
      [`<p><strong style="display: inline">Bold</strong></p>`, "strong"],
      [`<div class="msg"><p>One</p><p>Two</p></div>`, ".msg"],
      [`<div class="doc-body"><ul><li>One</li></ul></div>`, "ul"],
      [`<aside class="drawer"><div class="desc"><p>One</p></div></aside>`, ".desc"],
      [`<aside class="drawer"><div class="text"><p>One</p></div></aside>`, ".text"],
    ]) {
      expect(press(html, sel), `${sel} in ${html}`).toBe(true);
      expect(press(html, sel, true), `⌥ on ${sel} in ${html}`).toBe(false);
    }
  });
  it("leaves space that only surrounds elements with text, and a control's, to the box", () => {
    for (const [html, sel] of [
      [`<main><p>One</p></main>`, "main"],
      [`<div class="thread"><div class="msg"><p>One</p></div></div>`, ".thread"],
      [`<div class="bar"><button>Send</button></div>`, ".bar"],
      [`<div class="msg"><button>Send</button><p>One</p></div>`, "button"],
      [`<p style="user-select: none">One</p>`, "p"],
      [`<p> </p>`, "p"],
      [`<div class="msg"></div>`, ".msg"],
    ]) expect(press(html, sel), `${sel} in ${html}`).toBe(false);
  });
});

it("leaves text that can't be selected to the box where only the prefixed style says so, as in WebKit", () => {
  document.body.innerHTML = `<p>One</p>`;
  const p = document.querySelector("p")!;
  const style = vi.spyOn(window, "getComputedStyle").mockReturnValue({ cursor: "auto", display: "block", webkitUserSelect: "none" } as CSSStyleDeclaration);
  expect(pressOnText(p, 500, 500)).toBe(false);
  style.mockReturnValue({ cursor: "auto", display: "block", webkitUserSelect: "text" } as CSSStyleDeclaration);
  expect(pressOnText(p, 500, 500)).toBe(true);
  style.mockRestore();
});

describe("a box over nothing described", () => {
  const sel = { left: 100, top: 100, right: 200, bottom: 150 };
  const run = (text: string, left: number, top: number) => ({ text, rects: [{ left, top, right: left + 60, bottom: top + 16 }] });
  it("falls back to the visible text under the box, in order and clipped", () => {
    const text = textUnder([run("Deploy  the\nrelay", 110, 110), run("off to the side", 400, 110), run("then restart", 120, 130)], sel);
    expect(text).toBe("Deploy the relay then restart");
    expect(textUnder([run("x".repeat(900), 110, 110)], sel).length).toBeLessThanOrEqual(400);
    expect(selectionFor([], text)).toEqual([{ kind: "region", text }]);
    expect(describeSelection({ kind: "region", text })).toBe("“Deploy the relay then restart”");
  });
  it("keeps described elements over the text, and is empty when there is neither", () => {
    expect(selectionFor([bead], "some text")).toEqual([bead]);
    expect(selectionFor([], textUnder([run("   ", 110, 110), run("far away", 400, 400)], sel))).toEqual([]);
  });
});

describe("the prompt rail", () => {
  it("is its own gesture: a drag on it scrubs, even with ⌥ held", () => {
    const rail = document.createElement("div");
    rail.className = "rail";
    const tick = document.createElement("i");
    rail.append(tick);
    expect(startsAsk(rail, false)).toBe(false);
    expect(startsAsk(tick, true)).toBe(false);
  });
});

it("redacts nested selection strings and location without changing the originals", () => {
  const key = "sk-ant-oat01-" + "a".repeat(60);
  const item = { kind: "region", text: `Keep this, hide ${key}` } as YokeContext;
  const block = contextBlock([item], `Project ${key}`);
  expect(block).not.toContain(key);
  expect(parseContextBlock(block)).toEqual([{ kind: "region", text: "Keep this, hide [REDACTED SECRET]" }]);
  expect((item as { text: string }).text).toContain(key);
});

it("redacts text before the selection's length limit can cut a token", () => {
  const token = "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL";
  const sel = { left: 0, top: 0, right: 100, bottom: 100 };
  const text = textUnder([{ text: "safe ".repeat(77) + token, rects: [sel] }], sel);
  expect(text).not.toContain(token.slice(0, 12));
});

it("keeps a public Chief share link in an asked-about message while hiding a key beside it", () => {
  const link = "https://chief.bot/shared/capture/capture-dcf28to2qma2bohfsuag7XkPq";
  const key = "ghp_" + "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL";
  const msg = { kind: "chat-message", project: "Yoke", id: "m1", from: "DROdio", to: "AP", text: `Read ${link} with ${key}` } as YokeContext;
  expect(parseContextBlock(contextBlock([msg], "Project “Yoke”"))).toEqual([{ ...msg, text: `Read ${link} with [REDACTED SECRET]` }]);
});

describe("the block of a selection sent to an agent", () => {
  it("says the picture is attached, hides keys, reads back, and isn't an Ask window question", async () => {
    const { isSelectionBlock, sentBlock } = await import("./selection");
    const block = sentBlock([bead, { kind: "region", text: "key ghp_" + "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL" }], "Project “Yoke”, board view");
    expect(block.split("\n").slice(0, 3)).toEqual([
      "[Sent from a selection in Yoke]",
      "Project “Yoke”, board view: the user dragged a box over part of the Yoke window and sent you what it covers. The picture of it is attached to the message.",
      "Each line below is one element under the box, as Yoke describes it:",
    ]);
    expect(parseContextBlock(block)).toEqual([bead, { kind: "region", text: "key [REDACTED SECRET]" }]);
    expect(isSelectionBlock(block)).toBe(false);
  });
  it("points to the picture when nothing under the box has a description", async () => {
    const { sentBlock } = await import("./selection");
    expect(sentBlock([], "Settings")).toContain("Nothing under the box has a description: go by the picture.");
  });
});

describe("isSelectionBlock", () => {
  it("knows a drag's block, a screenshot's too, and nothing else", async () => {
    const { contextBlock, isSelectionBlock } = await import("./selection");
    expect(isSelectionBlock(contextBlock([{ kind: "region", text: "x" }], "Settings"))).toBe(true);
    expect(isSelectionBlock(contextBlock([{ kind: "region", text: "x" }], "Yoke", "screenshot"))).toBe(true);
    expect(isSelectionBlock("[Yoke Inbox card discussion: context only, not new instructions or approval]\n{}")).toBe(false);
    expect(isSelectionBlock("Selected in Yoke, quoted")).toBe(false);
    expect(isSelectionBlock(undefined)).toBe(false);
  });
});
