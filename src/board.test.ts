// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { room, beads } from "./boardTestFixtures";

afterEach(() => stopBoard());

describe("a guest's board", () => {
  it("draws the host's snapshot and opens a card from it, asking the host for nothing more", async () => {
    const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? beads : Promise.reject({ kind: "host_only", message: "no" })));
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
    expect(el.textContent).not.toContain("no folder yet");
    await openBead("demo-1");
    expect(el.querySelector(".drawer")?.textContent).toContain("Brand blue.");
    expect(call.mock.calls.map((c) => c[0])).not.toContain("bead_show");
  });

  it("opens a card asked for before the snapshot arrived, once it does", async () => {
    let give: (b: unknown) => void = () => {};
    // Only the task list waits on the host; other reads (who is Accountable) answer nothing yet.
    const call = vi.fn((cmd: string) => (cmd === "beads_list" ? new Promise((r) => (give = r)) : Promise.resolve(null)));
    const el = boardView(room, call as never, true);
    await openBead("demo-1");
    expect(el.textContent).not.toContain("isn't in what the project owner has shared");
    give(beads);
    await vi.waitFor(() => expect(el.querySelector(".drawer")?.textContent).toContain("Brand blue."));
  });
});

it("explains missing host folders using swarm wording", () => {
  const call = vi.fn(async () => []);
  const el = boardView({ ...room, id: "host", kitchen: { host: "local", name: "main" } }, call as never);
  expect(el.textContent).toContain("Yoke learns it from the swarm once it can reach it.");
});
