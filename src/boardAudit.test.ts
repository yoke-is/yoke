// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { auditLog, splitComments } from "./boardLogic";
import { hostTask } from "./boardTestFixtures";

const c = (author: string, text: string, at = "2026-12-16T05:00:00Z") => ({ author, text, created_at: at });

describe("a task's comments and audit log", () => {
  it("keeps people's comments and agents' asks in Comments, and moves agents' notes to the log", () => {
    const { people, notes } = splitComments([
      c("DROdio", "Ship it after the release."),
      c("finch", "PR #966 queued at 78a7916a."),
      c("Finch ", "Unblock: approve merging #973 (sign-in)."),
      c("finch", "Should the chip read High risk?"),
      c("someone-new", "Status: still waiting."),
      c("imac-ph5", "Rebased; see https://github.com/yoke-is/yoke/pull/9?diff=split for the diff."),
      c("finch", "Merge it (PR #9)?)"),
      c("finch", 'Did you mean "staging?"'),
      c("finch", "Merge https://github.com/yoke-is/yoke/pull/9?"),
      c("finch", "Is this the one (https://github.com/yoke-is/yoke/pull/9)?"),
    ], ["finch", "imac-ph5"]);
    expect(people.map((x) => x.text)).toEqual(["Ship it after the release.", "Unblock: approve merging #973 (sign-in).", "Should the chip read High risk?", "Status: still waiting.", "Merge it (PR #9)?)", 'Did you mean "staging?"', "Merge https://github.com/yoke-is/yoke/pull/9?", "Is this the one (https://github.com/yoke-is/yoke/pull/9)?"]);
    expect(notes.map((x) => x.text)).toEqual(["PR #966 queued at 78a7916a.", "Rebased; see https://github.com/yoke-is/yoke/pull/9?diff=split for the diff."]);
  });

  it("lists notes and Accountable changes together, newest first, saying what it was before", () => {
    const log = auditLog([c("finch", "Tests pass.", "2026-12-16T05:00:00Z")], [
      { at: Date.parse("2026-12-16T04:00:00Z"), by: "DROdio", before: null, after: "Ana" },
      { at: Date.parse("2026-12-16T06:00:00Z"), by: "Ben", before: "Ana", after: null },
    ]);
    expect(log.map((e) => `${e.who}: ${e.text}`)).toEqual([
      "Ben: Put Accountable back to the default (was Ana)",
      "finch: Tests pass.",
      "DROdio: Made Ana Accountable",
    ]);
  });
});

describe("the task page's audit log", () => {
  afterEach(() => { stopBoard(); document.body.replaceChildren(); });

  it("sits closed under Comments, holding the agent's notes and each Accountable change", async () => {
    const proj = { id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
    const changes: unknown[] = [];
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "beads_list") return [{ ...hostTask }];
      if (cmd === "bead_show") return { bead: { ...hostTask }, comments: [c("DROdio", "Make it blue."), c("finch", "Tests pass at 78a7916a."), c("finch", "Unblock: approve the colour?")] };
      if (cmd === "host_name") return "DROdio";
      if (cmd === "accountable_list") return {};
      if (cmd === "accountable_history") return changes.slice();
      if (cmd === "accountable_set") { changes.push({ at: Date.parse("2026-12-16T06:00:00Z"), by: "DROdio", before: null, after: args!.name }); return "DROdio"; }
      return null;
    });
    document.body.append(boardView(proj, call as never, false, undefined, undefined, undefined, undefined, undefined, undefined, () => ["finch"]));
    await openBead(hostTask.id);
    const drawer = () => document.querySelector<HTMLElement>(".drawer")!;
    await vi.waitFor(() => expect(drawer().querySelector(".task-audit")).not.toBeNull());
    const sections = [...drawer().querySelectorAll("[data-task-section]")].map((n) => n.getAttribute("data-task-section"));
    expect(sections.slice(-2)).toEqual(["comments", "audit log"]);
    expect(drawer().querySelector<HTMLDetailsElement>(".task-audit")!.open).toBe(false);
    expect([...drawer().querySelectorAll(".comment .text")].map((n) => n.textContent)).toEqual(["Unblock: approve the colour?", "Make it blue."]);
    expect(drawer().querySelector(".task-audit > summary")!.textContent).toBe("Audit log (1)");
    expect(drawer().querySelector(".audit-list")!.textContent).toContain("Tests pass at 78a7916a.");
    await vi.waitFor(() => expect(drawer().querySelector(".accountable-pick")).not.toBeNull());
    const pick = drawer().querySelector<HTMLSelectElement>(".accountable-pick")!;
    pick.value = "DROdio";
    pick.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(drawer().querySelector(".task-audit > summary")!.textContent).toBe("Audit log (2)"));
    expect(drawer().querySelector(".audit-list li")!.textContent).toContain("Made DROdio Accountable");
  });

  it("says so when who changed Accountable can't be read, and gives no count it doesn't have", async () => {
    const proj = { id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [{ ...hostTask }];
      if (cmd === "bead_show") return { bead: { ...hostTask }, comments: [c("finch", "Tests pass.")] };
      if (cmd === "accountable_history") throw { kind: "failed", message: "unreadable" };
      return null;
    });
    document.body.append(boardView(proj, call as never, false, undefined, undefined, undefined, undefined, undefined, undefined, () => ["finch"]));
    await openBead(hostTask.id);
    const audit = () => document.querySelector<HTMLElement>(".drawer .task-audit")!;
    await vi.waitFor(() => expect(audit().textContent).toContain("couldn't be read"));
    expect(audit().querySelector("summary")!.textContent).toBe("Audit log");
    expect(audit().textContent).toContain("Tests pass.");
  });
});
