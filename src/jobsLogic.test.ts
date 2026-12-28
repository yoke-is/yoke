import { describe, expect, it } from "vitest";
import { canEditJobs, choices, readJobs, ruleLine, splitNames } from "./jobsLogic";

const view = readJobs({
  jobs: {
    marketing: { on: true, lead: "vale", workers: ["reed", "fern"], rules: [], version: 1 },
    engineering: { on: false, lead: "pine", version: 0 },
  },
  changes: { marketing: 2 },
});

describe("jobs as the page shows them", () => {
  it("reads nothing as no jobs", () => {
    expect(readJobs(null)).toEqual({ jobs: {}, changes: {} });
  });

  it("lets only the host or an admitted Owner edit", () => {
    expect(canEditJobs(false, false)).toBe(true);
    expect(canEditJobs(true, true)).toBe(true);
    expect(canEditJobs(true, false)).toBe(false);
  });

  it("offers each agent once, never the Concierge", () => {
    const agents = [
      { name: "sous", role: "sous" },
      { name: "Vale", role: "eng" },
      { name: "reed", role: "copywriter" },
      { name: "pine", role: "eng" },
      { name: "oak", role: "eng" },
    ];
    expect(choices(agents, view, "engineering")).toEqual(["pine", "oak"]);
    expect(choices(agents, view, "marketing")).toEqual(["Vale", "reed", "oak"]);
  });

  it("splits who may on commas and says a rule plainly", () => {
    expect(splitNames(" copywriter, , reed ")).toEqual(["copywriter", "reed"]);
    expect(ruleLine({ id: "r1", text: "Only the Copywriter writes copy.", check: { label: "copy", allowed: ["copywriter"], fallback: "Ask the lead" }, blocking: true })).toBe(
      "Only the Copywriter writes copy. (stops work: tasks labelled copy, only copywriter)",
    );
    expect(ruleLine({ id: "r2", text: "Keep it short." })).toBe("Keep it short.");
  });
});
