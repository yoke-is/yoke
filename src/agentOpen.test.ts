// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isOpen, reloadOpen, setOpen } from "./agentOpen";

describe("open agent rows", () => {
  beforeEach(() => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    reloadOpen();
  });

  it("are closed by default and stay as the person left them, per project and agent", () => {
    expect(isOpen("p", "app")).toBe(false);
    setOpen("p", "app", true);
    expect(isOpen("p", "app")).toBe(true);
    expect(isOpen("q", "app")).toBe(false);
    expect(isOpen("p", "rev")).toBe(false);
    // Read again, as after a restart.
    reloadOpen();
    expect(isOpen("p", "app")).toBe(true);
    setOpen("p", "app", false);
    reloadOpen();
    expect(isOpen("p", "app")).toBe(false);
  });

  it("reads an unreadable list as nothing open", () => {
    localStorage.setItem("yoke.agents-open", "{not json");
    expect(isOpen("p", "app")).toBe(false);
    localStorage.setItem("yoke.agents-open", JSON.stringify({ p: true }));
    reloadOpen();
    expect(isOpen("p", "app")).toBe(false);
  });
});
