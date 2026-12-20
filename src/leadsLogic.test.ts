import { describe, expect, it } from "vitest";
import { badge, leads, whoLine, type JobStatus } from "./leadsLogic";
import type { JobsView } from "./jobsLogic";

const agents = [
  { name: "sous", role: "sous" },
  { name: "vale", role: "lead" },
  { name: "ash", role: "copywriter" },
  { name: "oak", role: "engineer" },
  { name: "pine", role: "engineer" },
  { name: "elm", role: "eng" },
];
const view: JobsView = {
  jobs: {
    marketing: { on: true, lead: "Vale", workers: ["ash", "oak"], version: 2, rules: [{ id: "r1", text: "Only copywriters write copy." }] },
    engineering: { on: true, lead: "pine", workers: ["oak"], version: 1, rules: [] },
  },
  changes: {},
};
const status = (s: Partial<JobStatus>): JobStatus => ({ version: 1, rules: [], blocked: 0, to_review: 0, ...s });

describe("leads", () => {
  it("lists every agent once: the Concierge, each job's lead and workers, then the rest", () => {
    const l = leads(agents, view, null, (a) => a.name, () => "");
    expect(l.concierge?.name).toBe("sous");
    expect(l.jobs.map((j) => [j.name, j.members.map((a) => a.name)])).toEqual([["Marketing", ["vale", "ash", "oak"]], ["Engineering", ["pine"]]]);
    expect(l.others.map((a) => a.name)).toEqual(["elm"]);
    const all = [l.concierge, ...l.jobs.flatMap((j) => j.members), ...l.others].map((a) => a!.name);
    expect(all.sort()).toEqual(agents.map((a) => a.name).sort());
    // oak, also an Engineering worker, is counted where it is listed: under Marketing.
    expect(l.jobs.map(whoLine)).toEqual(["vale · 2 workers", "pine · 0 workers"]);
  });

  it("keeps a line that needs a person on the closed row, over the rule's flag", () => {
    const st = { marketing: status({ version: 2, to_review: 1, flag: "Copy goes to a copywriter", rules: [{ id: "r1", verdict: "exception", breaks: [{ bead: "yoke-1", title: "Headline", assignee: "oak" }] }] }) };
    const flagged = leads(agents, view, st, (a) => a.name, () => "").jobs[0]!;
    expect([flagged.line, flagged.urgent]).toEqual(["Copy goes to a copywriter", false]);
    expect(flagged.cards).toEqual([{ bead: "yoke-1", title: "Headline", assignee: "oak", rule: "r1", version: 2, text: "Only copywriters write copy." }]);
    const held = leads(agents, view, st, (a) => a.name, (a) => (a.name === "ash" ? "Blocked: login" : "")).jobs[0]!;
    expect([held.line, held.urgent]).toEqual(["Blocked: login", true]);
    expect(leads(agents, view, null, (a) => a.name, (a) => (a.name === "elm" ? "task-9 needs you" : "")).othersLine).toBe("task-9 needs you");
  });

  it("says blocked first, then to review, then whether every rule holds", () => {
    expect(badge(undefined)).toBeNull();
    expect(badge(status({ blocked: 2, to_review: 1 }))).toEqual({ tone: "red", text: "2 blocked" });
    expect(badge(status({ to_review: 1 }))).toEqual({ tone: "amber", text: "1 to review" });
    expect(badge(status({ rules: [{ id: "r1", verdict: "checked", breaks: [] }] }))).toEqual({ tone: "plain", text: "Checked" });
    expect(badge(status({ rules: [{ id: "r1", verdict: "not_checked", breaks: [] }] }))?.text).toBe("Not checked");
    expect(badge(status({}))?.text).toBe("Not checked");
  });

  it("names the lead as the panel shows it, or says there's none", () => {
    const l = leads(agents, { ...view, jobs: { ...view.jobs, engineering: { on: true, lead: "gone", workers: [], version: 1 } } }, null, (a) => a.name.toUpperCase(), () => "");
    expect(l.jobs.map(whoLine)).toEqual(["VALE · 2 workers", "No lead · 0 workers"]);
  });
});
