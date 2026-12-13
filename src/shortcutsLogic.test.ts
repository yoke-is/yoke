import { describe, expect, it } from "vitest";
import { ariaKeys, glyphs, sheetRows, SHORTCUTS, shortcutFor, stepProject } from "./shortcutsLogic";

const key = (code: string, mods: Partial<Record<"metaKey" | "shiftKey" | "ctrlKey" | "altKey", boolean>> = {}) => ({ code, metaKey: false, shiftKey: false, ctrlKey: false, altKey: false, ...mods });

describe("shortcut table", () => {
  it("has unique ids and unique keys", () => {
    expect(new Set(SHORTCUTS.map((s) => s.id)).size).toBe(SHORTCUTS.length);
    expect(new Set(SHORTCUTS.map((s) => s.accel)).size).toBe(SHORTCUTS.length);
  });

  it("uses Command, never Control or Option", () => {
    for (const s of SHORTCUTS) expect(s.accel).not.toMatch(/Ctrl|Control|Alt|Option|CmdOrCtrl/);
  });

  it("covers the agreed map", () => {
    const shown = Object.fromEntries(SHORTCUTS.map((s) => [s.id, glyphs(s.accel)]));
    expect(shown).toMatchObject({
      settings: "⌘,", swarms: "⌘⇧S", "project-1": "⌘1", "project-9": "⌘9", "previous-project": "⌘[", "next-project": "⌘]",
      "new-project": "⌘N", chat: "⌘⇧C", board: "⌘⇧B", memory: "⌘⇧M", deploy: "⌘⇧D", "message-box": "⌘L",
      "add-agent": "⌘⇧A", invite: "⌘⇧I", "emergency-stop": "⌘⇧.", "close-panel": "Esc", shortcuts: "⌘/",
    });
  });
});

describe("shortcutFor", () => {
  it("matches by physical key, so shifted punctuation still matches", () => {
    expect(shortcutFor(key("Period", { metaKey: true, shiftKey: true }))?.id).toBe("emergency-stop");
    expect(shortcutFor(key("KeyC", { metaKey: true, shiftKey: true }))?.id).toBe("chat");
    expect(shortcutFor(key("Digit3", { metaKey: true }))?.id).toBe("project-3");
    expect(shortcutFor(key("BracketRight", { metaKey: true }))?.id).toBe("next-project");
    expect(shortcutFor(key("Escape"))?.id).toBe("close-panel");
  });

  it.each([
    ["plain C", key("KeyC")],
    ["⌘C (copy)", key("KeyC", { metaKey: true })],
    ["⌃⇧C", key("KeyC", { ctrlKey: true, shiftKey: true })],
    ["⌘⌃⇧C", key("KeyC", { metaKey: true, ctrlKey: true, shiftKey: true })],
    ["⌘⌥1", key("Digit1", { metaKey: true, altKey: true })],
    ["⌘. (the immediate stop)", key("Period", { metaKey: true })],
    ["⇧Escape", key("Escape", { shiftKey: true })],
  ])("leaves %s alone", (_, e) => {
    expect(shortcutFor(e)).toBeUndefined();
  });
});

describe("display", () => {
  it("writes Mac glyphs and aria-keyshortcuts", () => {
    expect(glyphs("Cmd+Shift+.")).toBe("⌘⇧.");
    expect(ariaKeys("Cmd+Shift+C")).toBe("Meta+Shift+C");
    expect(ariaKeys("Cmd+,")).toBe("Meta+,");
  });

  it("collapses the nine project keys into one sheet row", () => {
    const go = sheetRows().find((g) => g.group === "Go")!.rows;
    expect(go.filter((r) => r.label.startsWith("Project"))).toEqual([{ keys: "⌘1–⌘9", label: "Projects, in sidebar order" }]);
    expect(sheetRows().flatMap((g) => g.rows).some((r) => r.label.endsWith("…"))).toBe(false);
  });
});

describe("stepProject", () => {
  const ids = ["a", "b", "c"];
  it("moves in sidebar order and wraps", () => {
    expect(stepProject(ids, "b", 1)).toBe("c");
    expect(stepProject(ids, "c", 1)).toBe("a");
    expect(stepProject(ids, "a", -1)).toBe("c");
  });
  it("starts at an end when nothing listed is selected", () => {
    expect(stepProject(ids, null, 1)).toBe("a");
    expect(stepProject(ids, "gone", -1)).toBe("c");
    expect(stepProject([], "a", 1)).toBeUndefined();
  });
});
