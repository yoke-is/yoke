// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { composer, hasComposerDrafts } from "./composer";

const { p, joined, app } = vi.hoisted(() => {
  const p = { id: "room", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
  const joined = { room: "room", member: "user_sam", name: "Sam", connected: false, host_online: false, admitted: true, access: "collaborator", removed: false, deleted: false, left_org: false, problem: null, omitted_beads: 0, outbox: [] };
  const app = {
    call: vi.fn(async () => null),
    render: vi.fn(),
    setView: vi.fn(),
    setMode: vi.fn(),
    selectedProject: () => p,
    state: { role: "guest", joined: { ...joined }, projects: [p], selected: "room" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
  };
  return { p, joined, app };
});
vi.mock("../app", () => app);
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} });

describe("a guest the room no longer lets in", () => {
  beforeEach(() => {
    app.state.joined = { ...joined };
  });

  it.each([
    [{ removed: true }, "The host removed you from this project"],
    [{ removed: true, left_org: true }, "This project no longer lets your Yoke account in"],
    [{ removed: true, deleted: true }, "The host stopped sharing this project"],
  ])("gets a greyed composer that says why (%o)", (ended, why) => {
    Object.assign(app.state.joined, ended);
    const wrap = composer(p as never);
    const box = wrap.querySelector("textarea")!;
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe(why);
    expect(wrap.querySelector(".vc-send")).toBeNull();
  });

  it("still gets a working composer while in the room", () => {
    const box = composer(p as never).querySelector("textarea")!;
    expect(box.disabled).toBe(false);
  });

  it("keeps what they were typing when the room lets them go, so an update waits for it", () => {
    const box = composer(p as never).querySelector("textarea")!;
    box.value = "One more thing";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    Object.assign(app.state.joined, { removed: true });
    expect(composer(p as never).querySelector("textarea")!.disabled).toBe(true);
    expect(hasComposerDrafts()).toBe(true);
  });
});
