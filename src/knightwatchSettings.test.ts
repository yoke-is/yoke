// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { COST, knightwatchSection, type KnightwatchSettings } from "./knightwatchSettings";
import type { Project } from "./logic";
import { state } from "./app";

vi.mock("./app", () => ({ state: { role: "host" } }));
beforeEach(() => { state.role = "host"; });

const project = (id: string, name: string, over: Partial<Project> = {}) => ({ id, name, folder: `/p/${id}`, kitchen: { host: "", name: id }, ...over }) as Project;
const projects = [project("p1", "Yoke"), project("p2", "Site"), project("r", "Remote helper", { remote_agent: true })];

function mount(call: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  return knightwatchSection(call as never, () => projects)!;
}

const pickers = (el: HTMLElement) => [...el.querySelectorAll<HTMLSelectElement>("select")];

describe("knightwatchSection", () => {
  it.each(["guest", "fresh"] as const)("hides host settings for role %s without invoking host-only commands", (role) => {
    state.role = role;
    const call = vi.fn(async () => { throw { kind: "host_only", message: "Only the owner's Mac can do that." }; });
    expect(mount(call)).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("offers each project a mode, Automatic unless one was saved, with Setup needed and the cost line", async () => {
    const el = mount(async (cmd) => (cmd === "knightwatch_settings" ? { modes: { p2: "off" } } : undefined));
    await vi.waitFor(() => expect(pickers(el).length).toBe(2));
    expect(pickers(el).map((s) => [s.getAttribute("aria-label"), s.value])).toEqual([
      ["Knightwatch for Yoke", "automatic"],
      ["Knightwatch for Site", "off"],
    ]);
    expect([...pickers(el)[0].options].map((o) => o.textContent)).toEqual(["Automatic", "On request", "Off"]);
    expect(el.querySelector(".setup")?.textContent).toBe("Setup needed");
    expect(el.textContent).toContain(COST);
  });

  it("saves a change and keeps what the backend saved", async () => {
    let saved: KnightwatchSettings = { modes: {} };
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "set_knightwatch_mode") saved = { modes: { ...saved.modes, [args!.project as string]: args!.mode as "off" } };
      return saved;
    });
    const el = mount(call);
    await vi.waitFor(() => expect(pickers(el).length).toBe(2));
    pickers(el)[0].value = "on-request";
    pickers(el)[0].dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("set_knightwatch_mode", { project: "p1", mode: "on-request" }));
    await vi.waitFor(() => expect(pickers(el)[0].value).toBe("on-request"));
    expect(el.querySelector(".notice")).toBeNull();
  });

  it("puts a change that didn't save back to the saved mode and says so", async () => {
    const el = mount(async (cmd) => {
      if (cmd === "set_knightwatch_mode") throw { message: "Permission denied (os error 13)" };
      return { modes: { p1: "off" } };
    });
    await vi.waitFor(() => expect(pickers(el).length).toBe(2));
    pickers(el)[0].value = "automatic";
    pickers(el)[0].dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(el.querySelector(".notice")?.textContent).toBe("Couldn't save Knightwatch for Yoke. It stays Off."));
    expect(pickers(el)[0].value).toBe("off");
    expect(el.textContent).not.toContain("os error");
  });

  it("offers no picker, and no guessed default, when the settings can't be read", async () => {
    const el = mount(async () => {
      throw { message: "expected value at line 1 column 2" };
    });
    await vi.waitFor(() => expect(el.querySelector("[role=alert]")).not.toBeNull());
    expect(el.querySelector("[role=alert]")?.textContent).toBe("Can't read Knightwatch settings. Fix or delete knightwatch.json in Yoke's data folder, then reopen Settings.");
    expect(pickers(el)).toEqual([]);
    expect(el.textContent).not.toContain("line 1 column 2");
  });
});
