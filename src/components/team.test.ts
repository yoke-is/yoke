// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const action = {
  id: "A1",
  at: 1,
  project: "d",
  kind: "own_team",
  summary: "Gave DROdio its own Concierge, started in /d. Before, it shared Yoke's.",
  before: { host: "local", name: "yoke" },
  after: { host: "local", name: "d" },
  undone: false,
};
const app = {
  call: vi.fn(async (cmd: string) => (cmd === "last_project_action" ? action : cmd === "team_offer" ? false : null)),
  render: vi.fn(),
  loadProjects: vi.fn(async () => undefined),
  state: { role: "host", projects: [] as unknown[] },
};
vi.mock("../app", () => app);

const yoke = { id: "y", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const d = { id: "d", name: "DROdio", folder: "/d", kitchen: { host: "local", name: "d" } };
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("the own-team line", () => {
  it("shows Undo for an action on disk with nothing in memory, as after a restart, until Done dismisses it for good", async () => {
    const { teamLine } = await import("./team");
    app.state.projects = [yoke, d];
    teamLine(d as never);
    await settle();
    const line = teamLine(d as never)!;
    expect(line.textContent).toContain("Undo");
    expect(app.call).toHaveBeenCalledWith("last_project_action", { id: "d" });

    [...line.querySelectorAll("button")].find((b) => b.textContent === "Done")!.click();
    await settle();
    expect(app.call).toHaveBeenCalledWith("dismiss_project_action", { action: "A1" });
    expect(teamLine(d as never)).toBeNull();
  });
});
