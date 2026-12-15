// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
const saved = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
const { lastBuildView, setView, state } = await import("./app");
beforeEach(() => saved.clear());

it("sends Build back to the last of Chat and Board, across views and launches", () => {
  state.view = "chat";
  expect(lastBuildView()).toBe("chat");
  setView("board");
  setView("deploy");
  setView("memory");
  expect([lastBuildView(), saved.get("yoke.build")]).toEqual(["board", "board"]);
  setView("chat");
  setView("shipped");
  expect(lastBuildView()).toBe("chat");
});

it("remembers Board for a launch that opened on it, once the person leaves it", () => {
  // Restored from yoke.view at launch, with no Build view saved yet.
  state.view = "board";
  setView("deploy");
  expect(lastBuildView()).toBe("board");
});
