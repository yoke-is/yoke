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

  it("hands each change of the mark to whoever keeps the reader's place, and no other resize", () => {
    let width = 900;
    let told: (entries: { contentRect: { width: number } }[]) => void = () => {};
    vi.stubGlobal("ResizeObserver", class { constructor(cb: typeof told) { told = cb; } observe() {} });
    const main = document.createElement("main");
    main.className = "chat";
    Object.defineProperty(main, "clientWidth", { get: () => width });
    const resize = (to: number) => { width = to; told([{ contentRect: { width } }]); };
    const seen: string[] = [];
    markNarrowChat(main, (change) => { const was = main.className; change(); seen.push(`${was} -> ${main.className}`); });
    resize(700);
    expect(seen).toEqual([]);
    resize(400);
    resize(420);
    resize(900);
    expect(seen).toEqual(["chat -> chat narrow", "chat narrow -> chat"]);
  });

  it("keeps its mark when a change isn't made: off the page a chat reads as 0 wide", () => {
    let told: (entries: { contentRect: { width: number } }[]) => void = () => {};
    vi.stubGlobal("ResizeObserver", class { constructor(cb: typeof told) { told = cb; } observe() {} });
    const main = document.createElement("main");
    main.className = "chat";
    Object.defineProperty(main, "clientWidth", { get: () => 0 });
    markNarrowChat(main, () => {});
    told([{ contentRect: { width: 0 } }]);
    markNarrowChat(main);
    expect(main.className).toBe("chat");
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
