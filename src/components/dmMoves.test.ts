// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  render: vi.fn(), call: vi.fn(), select: vi.fn(), setMode: vi.fn(),
  state: { projects: [] as { id: string; name: string }[], selected: "old", mode: { kind: "view" }, joined: [] as unknown[] },
}));
vi.mock("../app", () => app);
vi.mock("../signin", async (real) => ({ ...(await real<object>()), signedInPerson: () => ({ user_id: "user_me" }) }));

const project = (id: string) => ({ id, name: "Comet" }) as never;

describe("a project whose host moved it to a new room takes its direct messages along", () => {
  let dm: typeof import("../dm");
  let panel: typeof import("./dmPanel");
  /** The box of the conversation open in project `id`, as drawn now. */
  const box = (id: string) => panel.dmPanel(project(id))?.querySelector("textarea") ?? null;
  const type = (id: string, other: string, words: string) => {
    dm.openDm(id, other);
    box(id)!.value = words;
  };
  beforeEach(async () => {
    vi.resetModules();
    app.call.mockReset();
    app.call.mockImplementation(async (cmd: string) =>
      cmd === "dm_conversation" ? { me: "user_me", messages: [] } : cmd === "dm_conversations" ? { me: "user_me", conversations: [] } : null);
    app.state.projects = [{ id: "old", name: "Comet" }, { id: "new", name: "Comet" }, { id: "else", name: "Harbor" }];
    dm = await import("../dm");
    panel = await import("./dmPanel");
  });

  it("the open conversation stays, in the same box", () => {
    type("old", "sam", "half a thought");
    const before = box("old");
    panel.followDms("old", "new");
    expect(dm.dmOpen("new")).toBe("sam");
    expect(box("new")).toBe(before);
    expect(before!.value).toBe("half a thought");
  });

  it("words left in a conversation closed before the move are there after it", () => {
    type("old", "sam", "for Sam");
    type("old", "wren", "for Wren");
    dm.closeDm();
    box("old");
    panel.followDms("old", "new");
    dm.openDm("new", "sam");
    expect(box("new")!.value).toBe("for Sam");
    dm.openDm("new", "wren");
    expect(box("new")!.value).toBe("for Wren");
    // None stays behind, for a project that is that room again.
    dm.openDm("old", "sam");
    expect(box("old")!.value).toBe("");
  });

  it("words typed to the same person in both rooms are both kept", () => {
    type("new", "sam", "typed there");
    type("old", "sam", "typed here");
    panel.followDms("old", "new");
    expect(box("new")!.value).toBe("typed there\n\ntyped here");
  });

  it("words left closed in both rooms are both kept", () => {
    type("new", "sam", "typed there");
    type("old", "sam", "typed here");
    dm.closeDm();
    box("old");
    panel.followDms("old", "new");
    dm.openDm("new", "sam");
    expect(box("new")!.value).toBe("typed there\n\ntyped here");
  });

  it("a message on its way when the project moves, and refused, is back in the box with why", async () => {
    let refuse = (_: unknown) => {};
    type("old", "sam", "on its way");
    app.call.mockImplementation((cmd: string) =>
      cmd === "dm_send" ? new Promise((_, no) => { refuse = no; }) : Promise.resolve({ me: "user_me", messages: [], conversations: [] }));
    panel.dmPanel(project("old"))!.querySelector<HTMLButtonElement>(".dm-send")!.click();
    dm.closeDm();
    box("old");
    panel.followDms("old", "new");
    refuse({ kind: "failed", message: "The project moved." });
    await new Promise((r) => setTimeout(r, 0));
    dm.openDm("new", "sam");
    expect(box("new")!.value).toBe("on its way");
    expect(panel.dmPanel(project("new"))!.querySelector<HTMLElement>(".dm-error")!.hidden).toBe(false);
  });

  it("another project's conversation and words stay where they are", () => {
    type("else", "sam", "for Harbor");
    panel.followDms("old", "new");
    expect(dm.dmOpen("else")).toBe("sam");
    expect(box("else")!.value).toBe("for Harbor");
  });

  it("a copy deleted before the move can still be brought back", async () => {
    dm.openDm("old", "sam");
    await dm.forgetDm();
    expect(dm.dmDeleted("old", "sam")).toBe(true);
    panel.followDms("old", "new");
    expect(dm.dmDeleted("new", "sam")).toBe(true);
    expect(dm.dmDeleted("old", "sam")).toBe(false);
  });
});
