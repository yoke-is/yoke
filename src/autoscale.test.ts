// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { autoscaleSection } from "./autoscale";
vi.mock("./agents", () => ({ autoRetire: { kept: new Set<string>() } }));
const flush = () => new Promise(r => setTimeout(r, 0));
describe("automatic staffing settings", () => {
  it("says it is on by default", async () => {
    const el = autoscaleSection(vi.fn(async () => ({ enabled: true, note: "", last: null, pending: null })) as never); await flush();
    expect(el.querySelector("input")!.checked).toBe(true);
    expect(el.textContent).toContain("On by default. Across your Macs");
    expect(el.querySelector("[role=status]")!.textContent).toBe("Automatic staffing is on. It waits for ready work and spare capacity.");
  });
  it("saves turning it on, and Undo switches it off", async () => {
    let enabled = false;
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "autoscale_set") enabled = !!args?.enabled;
      if (cmd === "autoscale_undo") enabled = false;
      return { enabled, note: "Added Finch (codex)", last: {}, pending: null };
    });
    const el = autoscaleSection(call as never); await flush();
    const box = el.querySelector("input")!;
    expect(box.checked).toBe(false);
    box.checked = true; box.dispatchEvent(new Event("change")); await flush();
    expect(call).toHaveBeenCalledWith("autoscale_set", { enabled: true });
    expect(box.checked).toBe(true);
    el.querySelector("button")!.click(); await flush();
    expect(call).toHaveBeenCalledWith("autoscale_undo", undefined);
    expect(box.checked).toBe(false);
  });
  it("hides Undo until there is a staffing change to undo, and shows the backend's pause", async () => {
    let last: unknown = null;
    const call = vi.fn(async () => ({ enabled: true, note: "Automatic staffing is on, paused while everything is stopped.", last, pending: null }));
    const el = autoscaleSection(call as never); await flush();
    const undo = [...el.querySelectorAll("button")].find((b) => b.textContent === "Undo last staffing change")!;
    expect(undo.hidden).toBe(true);
    expect(el.querySelector("[role=status]")!.textContent).toBe("Automatic staffing is on, paused while everything is stopped.");
    last = {};
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Refresh staffing status")!.click(); await flush();
    expect(undo.hidden).toBe(false);
    expect(undo.disabled).toBe(false);
  });
  it("restores a failed save and refuses Undo of an uncertain outcome", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "autoscale_set") throw Error("offline");
      return { enabled: false, note: "Check staffing", last: {}, pending: {} };
    });
    const el = autoscaleSection(call as never); await flush();
    expect(el.querySelector("button")!.disabled).toBe(true);
    const box = el.querySelector("input")!; box.checked = true; box.dispatchEvent(new Event("change")); await flush();
    expect(box.checked).toBe(false);
    expect(el.textContent).toContain("could not be updated");
  });
});

it("explains Keep before Undo and reloads the backend's confirmed Off state after refusal", async () => {
  let enabled = true;
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "autoscale_undo") { enabled = false; throw "This agent is kept. Turn off Keep before undoing its addition."; }
    return { enabled, note: "Added Atlas (codex)", last: { name: "Atlas" }, pending: null };
  });
  const el = autoscaleSection(call as never); await flush();
  el.querySelector("button")!.click(); await flush();
  expect(el.querySelector("input")!.checked).toBe(false);
  expect(el.textContent).toContain("Atlas is kept. Turn off Keep");
});

it("says how long a follow-up message can hold up Undo", async () => {
  const el = autoscaleSection(vi.fn(async () => ({ enabled: true, note: "", last: {}, pending: null })) as never); await flush();
  expect(el.innerHTML).toContain("an agent that is busy, kept or, for up to a day, has a follow-up message Yoke may still have to send again cannot be retired");
});

it("says that a message may still wait for the agent when Undo is refused for it", async () => {
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "autoscale_undo") throw "A person's message may still wait for that agent. Undo its addition once that is answered or cancelled.";
    return { enabled: false, note: "Added Atlas (codex)", last: { name: "Atlas" }, pending: null };
  });
  const el = autoscaleSection(call as never); await flush();
  el.querySelector("button")!.click(); await flush();
  expect(el.querySelector("[role=status]")!.textContent).toBe("Atlas may still have a message to answer. Try Undo again once it is answered or cancelled.");
});

it("asks for a refresh first when Undo is refused for a waiting message and the reload fails", async () => {
  let reads = 0;
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "autoscale_undo") throw "A person's message may still wait for that agent.";
    if (reads++ > 0) throw Error("offline");
    return { enabled: true, note: "Added Atlas (codex)", last: { name: "Atlas" }, pending: null };
  });
  const el = autoscaleSection(call as never); await flush();
  el.querySelector("button")!.click(); await flush();
  expect(el.querySelector("button")!.disabled).toBe(true);
  expect(el.querySelector("[role=status]")!.textContent).toBe("The agent may still have a message to answer. Once it is answered or cancelled, refresh staffing status, then try Undo again.");
});

it("does not name a stale agent when Undo is refused and the reload fails", async () => {
  let reads = 0;
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "autoscale_undo") throw "This agent is kept.";
    if (reads++ > 0) throw Error("offline");
    return { enabled: true, note: "Added Atlas (codex)", last: { name: "Atlas" }, pending: null };
  });
  const el = autoscaleSection(call as never); await flush();
  el.querySelector("button")!.click(); await flush();
  expect(el.querySelector("input")!.disabled).toBe(true);
  expect(el.querySelector("button")!.disabled).toBe(true);
  expect(el.textContent).not.toContain("Atlas is kept");
  expect(el.textContent).toContain("Refresh staffing status");
});
