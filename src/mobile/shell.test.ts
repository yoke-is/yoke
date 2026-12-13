// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { shellView } from "./shell";

describe("the phone shell's frame", () => {
  it("marks the current tab, titles the page after it, and switches tabs on a tap", () => {
    const go = vi.fn();
    const el = shellView({ tab: "waiting", link: { kind: "connected", mac: "imac" }, version: null }, go);
    expect(el.querySelector("h1")!.textContent).toBe("Waiting");
    expect(el.querySelector(".link")!.textContent).toBe("Connected to imac");
    const current = el.querySelectorAll('[aria-current="page"]');
    expect([...current].map((b) => b.textContent)).toEqual(["Waiting"]);
    [...el.querySelectorAll<HTMLButtonElement>(".tab")].find((b) => b.textContent === "Settings")!.click();
    expect(go).toHaveBeenCalledWith("settings");
  });

  it("shows the version in Settings once the app has read it", () => {
    const el = shellView({ tab: "settings", link: { kind: "unpaired" }, version: "0.1.0" }, () => {});
    expect(el.querySelector(".version")!.textContent).toBe("Yoke 0.1.0");
    expect(el.querySelector(".empty")).toBeNull();
  });
});
