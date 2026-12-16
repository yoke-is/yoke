// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, POLL_MS, stopBoard } from "./board";
import { room, beads } from "./boardTestFixtures";

afterEach(() => stopBoard());

describe("whose agent has a card", () => {
  const working = { ...beads[0], id: "demo-3", title: "Wire the relay", status: "in_progress", assignee: "DROdio" };
  const idle = { ...beads[0], id: "demo-4", title: "Pick a colour", assignee: "Pat" };
  const workers = () =>
    new Map([["demo-3", [{ agent: "Builder", owner: { name: "DROdio", this_mac: false } }]]]);
  const draw = async (w?: typeof workers) => {
    const call = vi.fn(async () => [working, idle]);
    const el = boardView(room, call as never, true, undefined, undefined, undefined, w);
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-3"]')).not.toBeNull());
    return el;
  };

  it("names the agent on a card and whose agent it is; a card no agent is on keeps bd's assignee", async () => {
    const el = await draw(workers);
    expect(el.querySelector('[data-bead-id="demo-3"] .worker')?.textContent).toBe("Builder · DROdio's agent");
    // bd's assignee is the shared git user, the agent's owner: not said twice.
    expect(el.querySelector('[data-bead-id="demo-3"] .assignee')).toBeNull();
    expect(el.querySelector('[data-bead-id="demo-4"] .worker')).toBeNull();
    expect(el.querySelector('[data-bead-id="demo-4"] .assignee')?.textContent).toBe("Pat");
  });

  it("takes bd's assignee for the owner whatever its case", async () => {
    const el = await draw(() => new Map([["demo-3", [{ agent: "Builder", owner: { name: "drodio", this_mac: true } }]]]));
    expect(el.querySelector('[data-bead-id="demo-3"] .assignee')).toBeNull();
  });

  it("keeps a person assigned in bd beside an agent that isn't theirs", async () => {
    const el = await draw(() => new Map([["demo-4", [{ agent: "Builder", owner: { name: "DROdio", this_mac: false } }]]]));
    expect(el.querySelector('[data-bead-id="demo-4"] .worker')?.textContent).toBe("Builder · DROdio's agent");
    expect(el.querySelector('[data-bead-id="demo-4"] .assignee')?.textContent).toBe("Pat");
  });

  it("redraws a card when an agent moves onto it, though nothing changed in bd", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let now = new Map<string, { agent: string; owner: { name: string; this_mac: boolean } }[]>();
      const el = await draw(() => now);
      expect(el.querySelector(".worker")).toBeNull();
      now = new Map([["demo-4", [{ agent: "Builder", owner: { name: "DROdio", this_mac: false } }]]]);
      await vi.advanceTimersByTimeAsync(POLL_MS + 1);
      await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-4"] .worker')?.textContent).toBe("Builder · DROdio's agent"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows working agents as pills and keeps owner details in the tooltip", async () => {
    const el = await draw(workers);
    await openBead("demo-3");
    const dl = el.querySelector(".drawer dl")!;
    const rows = [...dl.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(el.querySelector(".drawer .task-assignee")?.textContent).toContain("DROdio");
    expect(rows).toContainEqual(["Agent", "Builder"]);
    expect(dl.querySelector(".task-agent")?.getAttribute("title")).toBe("Builder · DROdio's agent");
    expect(dl.querySelector(".task-agent")?.getAttribute("aria-label")).toBe("Builder · DROdio's agent");
    await openBead("demo-4");
    expect([...el.querySelectorAll(".drawer dt")].map((d) => d.textContent)).not.toContain("Agent");
  });

  it("shows additional workers once when Responsible is already a working agent", async () => {
    const el = await draw(() => new Map([["demo-4", [
      { agent: "PAT", owner: { name: "DROdio", this_mac: false } },
      { agent: "Builder", owner: { name: "DROdio", this_mac: false } },
    ]]]));
    await openBead("demo-4");
    expect(el.querySelector(".drawer .task-assignee .task-agent")?.textContent).toBe("Pat");
    expect([...el.querySelectorAll(".drawer dl .task-agent")].map((pill) => pill.textContent)).toEqual(["Builder"]);

    await openBead("demo-3");
    expect(el.querySelector(".drawer dl .worker")).toBeNull();
  });

  it("without agents to go by, shows bd's assignee as before", async () => {
    const el = await draw();
    expect(el.querySelector('[data-bead-id="demo-3"] .s')?.textContent).toContain("DROdio");
    expect(el.querySelector(".worker")).toBeNull();
  });
});
