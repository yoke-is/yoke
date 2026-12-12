import { describe, expect, it } from "vitest";
import type { Project } from "./logic";
import { afterClose, clampHeight, iconAction, startFolder, tabTitle } from "./terminalLogic";

const here: Project = { id: "A", name: "Yoke", folder: "/Users/me/yoke", kitchen: { host: "local", name: "yoke" } };
const there: Project = { id: "B", name: "Site", folder: "/Users/me/site", kitchen: { host: "imac", name: "site" } };

describe("terminal tabs", () => {
  it("start in the project's folder on this Mac, and at home for another Mac's project", () => {
    expect(startFolder(here)).toBe("/Users/me/yoke");
    expect(startFolder(there)).toBe("");
  });

  it("are named for the project, numbered from the second, and never claim another Mac", () => {
    expect(tabTitle(here, [])).toBe("Yoke");
    expect(tabTitle(here, [{ project: "A" }, { project: "B" }])).toBe("Yoke 2");
    expect(tabTitle(there, [])).toBe("This Mac");
  });
});

describe("the composer's terminal icon", () => {
  it("opens a first tab for a project that has none", () => {
    expect(iconAction(false, [], -1, "A")).toEqual({ kind: "open-new" });
    expect(iconAction(true, [{ project: "B" }], 0, "A")).toEqual({ kind: "open-new" });
  });

  it("hides the drawer when it already shows this project's tab", () => {
    expect(iconAction(true, [{ project: "A" }], 0, "A")).toEqual({ kind: "hide" });
  });

  it("shows this project's tab again rather than opening another", () => {
    expect(iconAction(false, [{ project: "A" }], 0, "A")).toEqual({ kind: "show", tab: 0 });
    expect(iconAction(true, [{ project: "A" }, { project: "B" }, { project: "A" }], 1, "A")).toEqual({ kind: "show", tab: 2 });
  });
});

describe("closing a tab", () => {
  it("shows its neighbour, keeps the shown tab when another closes, and leaves none at the end", () => {
    expect(afterClose(3, 1, 1)).toBe(1);
    expect(afterClose(3, 2, 2)).toBe(1);
    expect(afterClose(3, 2, 0)).toBe(1);
    expect(afterClose(3, 0, 2)).toBe(0);
    expect(afterClose(1, 0, 0)).toBe(-1);
  });
});

describe("drawer height", () => {
  it("stays between a usable minimum and room for the thread", () => {
    expect(clampHeight(50, 900)).toBe(120);
    expect(clampHeight(300, 900)).toBe(300);
    expect(clampHeight(2000, 900)).toBe(640);
  });
});
