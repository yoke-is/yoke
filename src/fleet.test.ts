// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import type { FleetMac } from "./fleetLogic";

const mac: FleetMac = { host: "local", problem: null, agents: { working: 1, idle: 0, blocked: 0, other: 0 }, queued: 0, room: 2, capacity: 4, free_memory_percent: null, idle_cpu_percent: null, free_disk_gib: null, build_disk_gib: null, claimed: [{ agent: "oak", id: "yoke-1", title: "One" }], claims_problem: null };
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("Settings → Macs, agents and room on each", () => {
  it("reads nothing until Read is pressed, then lists each Mac", async () => {
    vi.resetModules();
    const { fleetSection } = await import("./fleet");
    const call = vi.fn(async () => [mac]);
    const box = fleetSection(call as never);
    expect(call).not.toHaveBeenCalled();
    expect(box.querySelector("button.fleet-read")!.textContent).toBe("Read your Macs");
    box.querySelector<HTMLButtonElement>("button.fleet-read")!.click();
    expect(box.querySelector<HTMLButtonElement>("button.fleet-read")!.disabled).toBe(true);
    await settle();
    expect(call).toHaveBeenCalledWith("fleet_read");
    expect([...box.querySelectorAll(".fleet-mac h4, .fleet-mac p, .fleet-claims li")].map((e) => e.textContent)).toEqual(["This Mac", "Room for about 2 more (runs about 4)", "Agents: 1 working, 0 idle; 0 tickets queued", "Tasks claimed: 1", "oak task-1: One"]);
    expect(box.querySelector("button.fleet-read")!.textContent).toBe("Read again");
    // A redraw of Settings keeps what was read.
    expect(fleetSection(call as never).querySelectorAll(".fleet-mac")).toHaveLength(1);
  });

  it("shows a read that ends after Settings redrew in the section now on screen", async () => {
    vi.resetModules();
    const { fleetSection } = await import("./fleet");
    let done: (v: FleetMac[]) => void = () => {};
    const call = vi.fn(() => new Promise<FleetMac[]>((r) => (done = r)));
    fleetSection(call as never).querySelector<HTMLButtonElement>("button.fleet-read")!.click();
    const shown = fleetSection(call as never);
    expect(shown.querySelector("button.fleet-read")!.textContent).toBe("Reading…");
    done([mac]);
    await settle();
    expect(shown.querySelector("button.fleet-read")!.textContent).toBe("Read again");
    expect(shown.querySelectorAll(".fleet-mac")).toHaveLength(1);
  });

  it("says why while everything is stopped, and a plain retry otherwise", async () => {
    vi.resetModules();
    const { fleetSection } = await import("./fleet");
    const stopped = vi.fn(async () => { throw { kind: "stopped", message: "Everything is stopped. Resume to read your Macs' agents." }; });
    const box = fleetSection(stopped as never);
    box.querySelector<HTMLButtonElement>("button.fleet-read")!.click();
    await settle();
    expect(box.querySelector("[role=alert]")!.textContent).toBe("Everything is stopped. Resume to read your Macs' agents.");
    const broke = fleetSection(vi.fn(async () => { throw { kind: "failed", message: "ssh: raw" }; }) as never);
    broke.querySelector<HTMLButtonElement>("button.fleet-read")!.click();
    await settle();
    expect(broke.querySelector("[role=alert]")!.textContent).toBe("Couldn't read your Macs. Try again.");
  });
});
