// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { composer, hasComposerDrafts } from "./composer";

const { p, own, joined, app } = vi.hoisted(() => {
  const p = { id: "room", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
  const own = { id: "mine", name: "Mine", folder: "/m", kitchen: { host: "local", name: "mine" }, chief: "AD" };
  const joined = { room: "room", member: "user_sam", name: "Sam", connected: false, host_online: false, admitted: true, access: "collaborator", removed: false, deleted: false, left_org: false, problem: null, omitted_beads: 0, outbox: [] };
  const app = {
    call: vi.fn(async () => null),
    render: vi.fn(),
    setView: vi.fn(),
    setMode: vi.fn(),
    selectedProject: () => p,
    state: { role: "guest" as "guest" | "host", joined: { ...joined }, projects: [p, own], selected: "room" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
  };
  return { p, own, joined, app };
});
vi.mock("../app", () => app);
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} });

// "guest": this Mac only joined. "host": it hosts its own projects and joined this one too.
describe.each(["guest", "host"] as const)("a project that no longer lets this Mac in (%s Mac)", (role) => {
  beforeEach(() => {
    app.state.role = role;
    app.state.joined = { ...joined };
  });

  it.each([
    [{ removed: true }, "An Owner removed you from this project"],
    [{ removed: true, left_org: true }, "This project no longer lets your Yoke account in"],
    [{ removed: true, deleted: true }, "The project owner stopped sharing this project"],
  ])("gets a greyed composer that says why (%o)", (ended, why) => {
    Object.assign(app.state.joined, ended);
    const wrap = composer(p as never);
    const box = wrap.querySelector("textarea")!;
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe(why);
    expect(wrap.querySelector(".vc-send")).toBeNull();
  });

  it("still gets a working composer while in the project", () => {
    const box = composer(p as never).querySelector("textarea")!;
    expect(box.disabled).toBe(false);
  });

  it("keeps what they were typing when the project lets them go, so an update waits for it", () => {
    const box = composer(p as never).querySelector("textarea")!;
    box.value = "One more thing";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    Object.assign(app.state.joined, { removed: true });
    expect(composer(p as never).querySelector("textarea")!.disabled).toBe(true);
    expect(hasComposerDrafts()).toBe(true);
  });
});

it("a Mac removed from the project it joined still writes in its own", () => {
  app.state.role = "host";
  app.state.joined = { ...joined, removed: true };
  // Switching projects disables the box for a moment, so look for the greyed composer itself.
  expect(composer(own as never).classList.contains("view-only")).toBe(false);
});
