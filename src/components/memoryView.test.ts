// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../logic";

const calls: [string, Record<string, unknown> | undefined][] = [];
let memory: unknown = { state: "off" };
const setMode = vi.fn();
vi.mock("../app", () => ({
  call: vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
    calls.push([cmd, a]);
    if (cmd === "memory_read") return memory;
    if (cmd === "beads_list") return [{ id: "srch-44", title: "Raise the crawl rate", issue_type: "task", parent: null, description: "", status: "open", priority: 2, assignee: null, labels: [], dependencies: [], created_at: null, updated_at: null, closed_at: null }];
    return null;
  }),
  render: vi.fn(),
  setMode: (m: unknown) => setMode(m),
}));

const { memoryView, resetMemory } = await import("./memoryView");
const p: Project = { id: "p1", name: "Search", folder: "/x", kitchen: { host: "local", name: "search" } };
const flush = () => new Promise((r) => setTimeout(r, 0));
const moment = (id: string, kind: string, text: string, key: string, at: number) => ({ id, kind, title: null, text, speaker: { key, name: key.split(":")[1] }, at, turn_ids: [] });

/** Draw, let the reads land, draw again (as the app's render would). */
async function drawn(): Promise<HTMLElement> {
  memoryView(p);
  await flush();
  const el = memoryView(p);
  document.body.replaceChildren(el);
  return el;
}

afterEach(() => {
  resetMemory();
  calls.length = 0;
  document.body.replaceChildren();
});

describe("the Memory view", () => {
  it("says it's off and points to Settings when the project isn't opted in", async () => {
    memory = { state: "off" };
    const el = await drawn();
    expect(el.textContent).toContain("Memory is off for this project");
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Open Settings")!.click();
    expect(setMode).toHaveBeenCalledWith({ kind: "settings" });
  });

  it("graphs and lists decisions, memories and actions, credited, with a filter for people or agents", async () => {
    memory = {
      state: "ready",
      moments: [
        moment("d", "decision", "Start srch-44 with 500 sites", "person:Marcus Webb", 2_000),
        moment("a", "request.do", "I'll start srch-44 once approved", "agent:crawler", 3_000),
        moment("m", "memory", "Infra caps the crawl at 4x", "person:Marcus Webb", 1_000),
        moment("q", "question.open", "Why?", "person:Dev Okafor", 4_000),
      ],
    };
    const el = await drawn();
    expect(el.querySelectorAll(".mem-hub")).toHaveLength(1);
    expect([...el.querySelectorAll(".mem-row .mem-text")].map((t) => t.textContent)).toEqual(["I'll start srch-44 once approved", "Start srch-44 with 500 sites", "Infra caps the crawl at 4x"]);
    expect(el.querySelector(".mem-row")!.textContent).toContain("crawler");

    [...el.querySelectorAll(".mem-filter button")].find((b) => b.textContent === "Agents")!.dispatchEvent(new Event("click"));
    const agents = memoryView(p);
    expect([...agents.querySelectorAll(".mem-row .mem-text")].map((t) => t.textContent)).toEqual(["I'll start srch-44 once approved"]);
  });

  it("credits Sparkle with a link to sparkle.ai, opened outside the app", async () => {
    memory = { state: "ready", moments: [] };
    const el = await drawn();
    const by = el.querySelector<HTMLAnchorElement>(".mem-by")!;
    expect(by.textContent).toBe("Powered by Sparkle");
    by.click();
    expect(calls).toContainEqual(["open_url", { url: "https://sparkle.ai" }]);
  });

  it("asks the core again each time the view is entered, not on every redraw", async () => {
    memory = { state: "no_key" };
    await drawn();
    memoryView(p);
    expect(calls.filter(([c]) => c === "memory_read")).toHaveLength(1);
    const { leaveMemory } = await import("./memoryView");
    leaveMemory();
    await drawn();
    expect(calls.filter(([c]) => c === "memory_read")).toHaveLength(2);
  });
});
