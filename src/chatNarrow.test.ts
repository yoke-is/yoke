// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { markNarrowChat } from "./chatNarrow";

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

  it("keeps its mark while the chat is off the page, where it reads as 0 wide", () => {
    const { main, resize } = chat();
    markNarrowChat(main);
    resize(900);
    resize(0);
    markNarrowChat(main);
    expect(main.className).toBe("chat");
    resize(500);
    resize(0);
    expect(main.className).toBe("chat narrow");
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
