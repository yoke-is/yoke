import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "./logic";

const { call } = vi.hoisted(() => ({ call: vi.fn(async (_cmd: string, _args: { title: string }) => {}) }));
vi.mock("./app", () => ({ call }));
const project = (name: string, subtitle?: string) => ({ id: name, name, subtitle }) as Project;
const settled = () => new Promise((done) => setTimeout(done));

describe("windowTitle", () => {
  it("names the project and its subtitle, the name alone without one, and Yoke with no project", async () => {
    const { windowTitle } = await import("./windowTitle");
    expect(windowTitle(project("Yoke", "Building Yoke"))).toBe("Yoke: Building Yoke");
    expect(windowTitle(project("Site", ""))).toBe("Site");
    expect(windowTitle(project("Site"))).toBe("Site");
    expect(windowTitle(project(" Site ", "  two\nlines "))).toBe("Site: two lines");
    expect(windowTitle(undefined)).toBe("Yoke");
  });
});

describe("showWindowTitle", () => {
  let show: (p?: Project) => void;
  const titles = () => call.mock.calls.map(([cmd, args]) => { expect(cmd).toBe("set_title"); return args.title; });
  beforeEach(async () => {
    vi.resetModules();
    call.mockReset().mockResolvedValue(undefined);
    show = (await import("./windowTitle")).showWindowTitle;
  });

  it("asks once per change, over a switch, a rename, a new subtitle and the last project leaving", async () => {
    show(undefined);
    for (const p of [project("A", "one"), project("A", "one"), project("B"), project("B2"), project("B2", "two"), undefined, undefined]) {
      show(p);
      await settled();
    }
    expect(titles()).toEqual(["Yoke", "A: one", "B", "B2", "B2: two", "Yoke"]);
  });

  it("takes the last project's name off a window that outlives the page, as when someone leaves their project", async () => {
    show(project("Garden", "Plans"));
    await settled();
    vi.resetModules();
    (await import("./windowTitle")).showWindowTitle(undefined);
    await settled();
    expect(titles()).toEqual(["Garden: Plans", "Yoke"]);
  });

  it("ends on the project on screen when the switch comes before the last title is set", async () => {
    let finish = () => {};
    call.mockImplementationOnce(() => new Promise<void>((done) => { finish = done; }));
    show(project("A"));
    show(project("B"));
    show(project("C"));
    expect(titles()).toEqual(["A"]);
    finish();
    await settled();
    expect(titles()).toEqual(["A", "C"]);
  });

  it("goes on to the next title after one that couldn't be set, without asking for that one again", async () => {
    call.mockRejectedValueOnce(new Error("no window"));
    show(project("A"));
    await settled();
    show(project("A"));
    await settled();
    show(project("B"));
    await settled();
    expect(titles()).toEqual(["A", "B"]);
  });
});
