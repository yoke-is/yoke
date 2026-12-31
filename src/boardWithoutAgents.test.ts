// @vitest-environment happy-dom
// The Board of a project made on a Mac that can't run agents, which may not have bd yet either.
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard, type ChatLinks } from "./board";
import type { Bead } from "./boardLogic";
import { beads } from "./boardTestFixtures";
import type { Project } from "./logic";

let n = 0;
const garden = (host = "local"): Project => ({ id: `garden-${++n}`, name: "Garden", folder: "/garden", kitchen: { host, name: "" } });
const noBd = { kind: "missing_tool", message: "tool not found: bd on local" };

afterEach(() => {
  stopBoard();
  document.body.replaceChildren();
});

const show = (p: Project, call: unknown, noAgents: boolean) => {
  const el = boardView(p, call as never, false, async () => false, undefined, { mentions: () => [], noAgents: () => noAgents } as unknown as ChatLinks);
  document.body.append(el);
  return el;
};

it("installs bd before it sets the folder up, then shows the tasks", async () => {
  const ran: string[] = [];
  const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
    if (cmd === "setup_install") ran.push(`install ${a!.step}`);
    if (cmd === "bd_init") ran.push("init");
    if (cmd === "beads_list") {
      if (ran.length < 2) throw noBd;
      return [{ ...beads[0], id: "garden-1", title: "Dig the beds" }];
    }
    return null;
  });
  const el = show(garden(), call, true);
  const button = await vi.waitFor(() => {
    const b = [...el.querySelectorAll("button")].find((x) => x.textContent === "Set up tasks");
    if (!b) throw new Error("not offered yet");
    return b;
  });
  expect(el.textContent).toContain("Tasks aren't set up on this Mac yet.");
  button.click();
  await vi.waitFor(() => expect(el.textContent).toContain("Dig the beds"));
  expect(ran).toEqual(["install bd", "init"]);
});

it("offers no install for another Mac's missing bd", async () => {
  const el = show(garden("imac"), vi.fn(async (cmd: string) => { if (cmd === "beads_list") throw noBd; return null; }), false);
  await vi.waitFor(() => expect(el.textContent).toContain("bd"));
  expect([...el.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Set up tasks");
});

it.each([[true, "Moved task-1 to In progress."], [false, "Moved task-1 to In progress. Couldn't tell the Concierge."]])("a moved task says the Concierge wasn't told only where there is one (no agents: %s)", async (noAgents, words) => {
  const b: Bead = { ...beads[0], id: "garden-1", title: "Dig the beds", status: "open", assignee: "Pat" };
  const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [{ ...b }];
    if (cmd === "bead_show") return { bead: { ...b }, comments: [] };
    if (cmd === "bead_write") { const w = a!.write as { status?: string }; if (w.status) b.status = w.status; return "Pat"; }
    return null;
  });
  const el = show(garden(), call, noAgents);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  const at = (type: string, x: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: x / 4 });
  el.querySelector('.lane .card[data-bead-id="garden-1"]')!.dispatchEvent(at("pointerdown", 0));
  const lane = el.querySelector('.lane[data-column="in_progress"]')!;
  lane.dispatchEvent(at("pointermove", 40));
  lane.dispatchEvent(at("pointerup", 40));
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain(words));
  expect(el.querySelector(".board-toast")?.textContent?.includes("Concierge")).toBe(!noAgents);
  // Its Undo says the same.
  [...el.querySelectorAll<HTMLButtonElement>(".board-toast button")].find((x) => x.textContent === "Undo")!.click();
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toBe(`Moved task-1 back to Backlog.${noAgents ? "" : " Couldn't tell the Concierge."}`));
});

it("an empty Board and a task's Approve name no Concierge", async () => {
  const b: Bead = { ...beads[0], id: "garden-1", title: "Dig the beds", status: "open", labels: ["needs-you"] };
  let list: Bead[] = [];
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return list;
    if (cmd === "bead_show") return { bead: b, comments: [{ author: "vale", text: "Unblock: approve buying the seeds.\n", created_at: "2026-12-17T10:00:00Z" }] };
    return null;
  });
  const empty = show(garden(), call, true);
  await vi.waitFor(() => expect(empty.textContent).toContain("No tasks yet."));
  expect(empty.textContent).not.toContain("Concierge");
  stopBoard();
  list = [b];
  const el = show(garden(), call, true);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("garden-1");
  const approve = await vi.waitFor(() => {
    const found = el.querySelector<HTMLElement>("button.approve");
    if (!found) throw new Error("not drawn yet");
    return found;
  });
  expect(approve.title).toBe('Posts "Approved. Go ahead." here');
});

it.each([[true, "No unblock instructions yet."], [false, "No unblock instructions yet. Ask the Concierge in Comments."]])("a blocked task nobody explained asks for a Concierge only where there is one (no agents: %s)", async (noAgents, words) => {
  const b: Bead = { ...beads[0], id: "garden-1", title: "Dig the beds", status: "open", labels: ["needs-you"], dependencies: [] };
  const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? [b] : cmd === "bead_show" ? { bead: b, comments: [] } : null));
  const el = show(garden(), call, noAgents);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("garden-1");
  await vi.waitFor(() => expect(el.textContent).toContain("No unblock instructions yet."));
  expect(el.textContent!.match(/No unblock instructions yet\.( Ask the Concierge in Comments\.)?/)![0]).toBe(words);
});
