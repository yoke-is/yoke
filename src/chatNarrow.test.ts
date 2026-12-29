// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { markNarrowChat, measureNarrowChat } from "./chatNarrow";

describe("markNarrowChat", () => {
  type Told = (entries: { contentRect: { width: number } }[]) => void;
  const observed: Told[] = [];
  afterEach(() => { observed.length = 0; vi.unstubAllGlobals(); });

  function chat() {
    vi.stubGlobal("ResizeObserver", class { constructor(cb: Told) { observed.push(cb); } observe() {} disconnect() {} });
    const main = document.createElement("main");
    main.className = "chat";
    // Measuring in the observer is what WebKit answers with a "ResizeObserver loop" error.
    Object.defineProperty(main, "clientWidth", { get: () => { throw new Error("measured the chat"); } });
    return { main, resize(width: number) { for (const cb of observed) cb([{ contentRect: { width } }]); } };
  }

  it("marks a chat under 568px narrow, and puts the mark back when its classes were reset", () => {
    const { main, resize } = chat();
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

  it("takes the mark of a chat back on the page from its real width, not the 0 it had off it", () => {
    const { main, resize } = chat();
    markNarrowChat(main);
    for (const [width, mark] of [[900, "chat"], [500, "chat narrow"]] as const) {
      resize(0);
      main.getBoundingClientRect = () => new DOMRect(0, 0, width, 600);
      measureNarrowChat(main);
      expect(main.className).toBe(mark);
      markNarrowChat(main);
      expect(main.className).toBe(mark);
    }
  });

  it("observes each chat once and leaves other views alone", () => {
    const { main } = chat();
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
