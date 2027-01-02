import { describe, expect, it } from "vitest";
import { macView, type FleetMac } from "./fleetLogic";

const read: FleetMac = { host: "local", problem: null, agents: { working: 3, idle: 1, blocked: 1, other: 2 }, queued: 1, room: 4, capacity: 12, free_memory_percent: 41.2, idle_cpu_percent: 63.8, free_disk_gib: null, build_disk_gib: null, claimed: [{ agent: "oak", id: "yoke-7k2.4", title: "Fleet view" }], claims_problem: null };

describe("a Mac in the fleet", () => {
  it("says its room, load, agents, queue and claimed tasks", () => {
    expect(macView(read)).toEqual({
      name: "This Mac",
      lines: ["Room for about 4 more (runs about 12); memory 41% free, CPU 64% idle", "Agents: 3 working, 1 idle, 1 blocked, 2 paused or other; 1 ticket queued", "Tasks claimed: 1"],
      claims: ["oak task-7k2.4: Fleet view"],
    });
  });

  it("says when the disk is too full to build on, and nothing about one with room", () => {
    expect(macView({ ...read, free_disk_gib: 15, build_disk_gib: 20 }).lines[1]).toBe("Disk: 15 GB free, needs 20 GB to build");
    expect(macView({ ...read, free_disk_gib: 20, build_disk_gib: 20 }).lines).toHaveLength(3);
  });

  it("leaves out empty states and says none for no claims", () => {
    const quiet = { ...read, host: "studio.local", agents: { working: 0, idle: 2, blocked: 0, other: 0 }, queued: 0, capacity: null, free_memory_percent: null, claimed: [] };
    expect(macView(quiet)).toEqual({ name: "studio.local", lines: ["Room for about 4 more", "Agents: 0 working, 2 idle; 0 tickets queued", "Tasks claimed: none"], claims: [] });
  });

  it("shows what it couldn't read as unknown, with why, never as zero", () => {
    const gone = { ...read, host: "imac", problem: "imac didn't answer within 60 s", agents: null, queued: null, room: null, capacity: null, claimed: null };
    expect(macView(gone)).toEqual({ name: "imac", lines: ["Room unknown: its load couldn't be read; memory 41% free, CPU 64% idle", "Agents unknown: imac didn't answer within 60 s", "Tasks claimed unknown"], claims: [] });
    expect(macView({ ...read, claimed: null, claims_problem: "couldn't read yoke's tasks: bd: exit 1" }).lines[2]).toBe("Tasks claimed unknown: Yoke couldn't read this Mac's tasks");
    expect(macView({ ...read, queued: null }).lines[1]).toBe("Agents: 3 working, 1 idle, 1 blocked, 2 paused or other; queue unknown");
  });

  it("keeps a bridge's or ssh's own error text off the screen", () => {
    expect(macView({ ...read, problem: "ssh: connect to host imac port 22: Operation timed out", agents: null }).lines[1]).toBe("Agents unknown: Yoke couldn't read this Mac's agents");
  });
});
