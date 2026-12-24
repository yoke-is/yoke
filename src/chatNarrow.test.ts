// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { markNarrowChat } from "./chatNarrow";

describe("markNarrowChat", () => {
  const observed: (() => void)[] = [];
  afterEach(() => { observed.length = 0; vi.unstubAllGlobals(); });

  function chat(width: number) {
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed.push(cb); } observe() {} disconnect() {} });
    const main = document.createElement("main");
    main.className = "chat";
    Object.defineProperty(main, "clientWidth", { configurable: true, get: () => width });
    return { main, resize(to: number) { width = to; for (const cb of observed) cb(); } };
  }

  it("marks a chat under 568px narrow, and keeps the mark through a redraw that resets its classes", () => {
    const { main, resize } = chat(900);
    markNarrowChat(main);
    expect(main.className).toBe("chat");
    resize(567);
    expect(main.className).toBe("chat narrow");
    main.className = "chat";
    markNarrowChat(main);
    expect(main.className).toBe("chat narrow");
    resize(568);
    expect(main.className).toBe("chat");
    main.className = "chat";
    markNarrowChat(main);
    expect(main.className).toBe("chat");
  });

  it("observes each chat once and leaves other views alone", () => {
    const { main } = chat(400);
    markNarrowChat(main);
    markNarrowChat(main);
    expect(observed).toHaveLength(1);
    const board = document.createElement("main");
    board.className = "board";
    markNarrowChat(board);
    expect(board.className).toBe("board");
    expect(observed).toHaveLength(1);
  });
});
