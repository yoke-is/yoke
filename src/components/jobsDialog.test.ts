// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../logic";
import { jobsForm } from "./jobsDialog";

const { call, isGuestIn, admittedOwner, state } = vi.hoisted(() => ({
  call: vi.fn(),
  isGuestIn: vi.fn<(id: string) => boolean>(),
  admittedOwner: vi.fn<(id: string) => object | null>(),
  state: {
    status: new Map([
      ["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous" }, { name: "vale", role: "eng" }, { name: "reed", role: "copywriter" }, { name: "fern", role: "research" }] }],
    ]),
  },
}));
vi.mock("../app", () => ({ call, state, showNotice: vi.fn() }));
vi.mock("../role", () => ({ isGuestIn, admittedOwner }));
vi.mock("../platform", () => ({ browserGuest: false }));

const project = { id: "p", name: "Yoke", folder: "/work", kitchen: { host: "local", name: "yoke" } } as Project;
const saved = {
  jobs: {
    marketing: {
      on: true,
      lead: "vale",
      workers: ["reed", "fern"],
      rules: [{ id: "r1", text: "Only the Copywriter writes marketing copy.", check: { label: "copy", allowed: ["copywriter"], fallback: "Assign campaign copy to a copywriter" }, blocking: true }],
      version: 1,
    },
  },
  changes: { marketing: 1 },
};
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.clearAllMocks();
  call.mockImplementation(async (cmd: string) => (cmd === "jobs_list" ? structuredClone(saved) : null));
});

describe("the Jobs dialog", () => {
  it("shows a Collaborator the rules to read, with nothing to change", async () => {
    isGuestIn.mockReturnValue(true);
    admittedOwner.mockReturnValue(null);
    const el = jobsForm(project);
    await settle();
    expect(el.textContent).toContain("Only the project's host and Owners can change these.");
    expect(el.textContent).toContain("Marketing, rules version 1");
    expect(el.textContent).toContain("Lead: vale · Workers: reed, fern");
    expect(el.textContent).toContain("Only the Copywriter writes marketing copy. (stops work: tasks labelled copy, only copywriter)");
    expect(el.querySelector("[data-job=engineering]")?.textContent).toContain("Not turned on.");
    expect(el.querySelectorAll("input, textarea, select")).toHaveLength(0);
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual([]);
  });

  it("lets an admitted Owner edit and saves against the job's change count", async () => {
    isGuestIn.mockReturnValue(true);
    admittedOwner.mockReturnValue({ member: "m1" });
    const el = jobsForm(project);
    await settle();
    const lead = el.querySelector<HTMLSelectElement>('[aria-label="Marketing lead"]')!;
    // The Concierge is never offered.
    expect([...lead.options].map((o) => o.value)).toEqual(["", "vale", "reed", "fern"]);
    expect(lead.value).toBe("vale");
    const words = el.querySelector<HTMLTextAreaElement>('[aria-label="Rule 1 words"]')!;
    words.value = "Only the Copywriter writes copy.";
    words.dispatchEvent(new Event("input"));
    const save = [...el.querySelectorAll<HTMLButtonElement>("[data-job=marketing] button")].find((b) => b.textContent === "Save")!;
    save.click();
    await settle();
    const [, args] = call.mock.calls.find(([cmd]) => cmd === "jobs_set")!;
    expect(args).toMatchObject({ id: "p", job: "marketing", expect: 1 });
    expect((args as { after: { rules: { text: string }[] } }).after.rules[0].text).toBe("Only the Copywriter writes copy.");
  });

  it("offers no Undo after a save that changed nothing, which would take back an earlier change", async () => {
    isGuestIn.mockReturnValue(false);
    admittedOwner.mockReturnValue(null);
    // The backend logs nothing for an unchanged job: the count stays at 1.
    call.mockImplementation(async () => structuredClone(saved));
    const el = jobsForm(project);
    await settle();
    [...el.querySelectorAll<HTMLButtonElement>("[data-job=marketing] button")].find((b) => b.textContent === "Save")!.click();
    await settle();
    const job = el.querySelector("[data-job=marketing]")!;
    expect(job.textContent).toContain("Nothing changed.");
    expect([...job.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Undo");
  });

  it("still shows a lead or worker who is no longer in the project, as Save keeps them", async () => {
    isGuestIn.mockReturnValue(false);
    admittedOwner.mockReturnValue(null);
    const gone = structuredClone(saved);
    gone.jobs.marketing.lead = "oak";
    gone.jobs.marketing.workers = ["reed", "birch"];
    call.mockImplementation(async (cmd: string) => (cmd === "jobs_list" ? structuredClone(gone) : null));
    const el = jobsForm(project);
    await settle();
    const lead = el.querySelector<HTMLSelectElement>('[aria-label="Marketing lead"]')!;
    expect(lead.value).toBe("oak");
    expect(lead.selectedOptions[0].textContent).toBe("oak (not in this project now)");
    expect(el.querySelector("[data-job=marketing]")!.textContent).toContain("birch (not in this project now)");
  });

  it("offers the host a fresh start when the saved jobs can't be read", async () => {
    isGuestIn.mockReturnValue(false);
    admittedOwner.mockReturnValue(null);
    call.mockRejectedValueOnce({ kind: "refused", message: "The saved jobs can't be read." });
    const el = jobsForm(project);
    await settle();
    expect(el.textContent).toContain("Couldn't read the jobs: The saved jobs can't be read.");
    expect(el.querySelector("button")?.textContent).toBe("Start over");
  });
});

describe("the Jobs dialog across a reload", () => {
  const editWords = (el: HTMLElement, text: string) => {
    const words = el.querySelector<HTMLTextAreaElement>('[aria-label="Rule 1 words"]')!;
    words.value = text;
    words.dispatchEvent(new Event("input"));
  };
  const jobsCarried = async () => (await import("../carry").then((c) => c.gather())).filter((c) => c.place === "jobs");

  beforeEach(async () => {
    isGuestIn.mockReturnValue(false);
    admittedOwner.mockReturnValue(null);
    (await import("./jobsDialog")).jobsFormClosed();
  });

  it("carries only a job changed in the form, with the change count it began from", async () => {
    const el = jobsForm(project);
    await settle();
    expect(await jobsCarried()).toEqual([]);
    editWords(el, "Only the Copywriter writes copy.");
    const carried = await jobsCarried();
    expect(carried.map((c) => [c.project, c.key, JSON.parse(c.text).base, JSON.parse(c.text).job.rules[0].text])).toEqual([
      ["p", "marketing", 1, "Only the Copywriter writes copy."],
    ]);
  });

  it("saves a carried job against the count it began from, so a change made since isn't overwritten", async () => {
    const { restore } = await import("../carry");
    const job = { ...structuredClone(saved.jobs.marketing), lead: "reed" };
    restore([{ project: "p", place: "jobs", key: "marketing", text: JSON.stringify({ job, base: 1 }) }]);
    // Someone else saved Marketing meanwhile.
    call.mockImplementation(async (cmd: string) => (cmd === "jobs_list" ? { ...structuredClone(saved), changes: { marketing: 2 } } : null));
    const el = jobsForm(project);
    await settle();
    expect(el.querySelector<HTMLSelectElement>('[aria-label="Marketing lead"]')!.value).toBe("reed");
    [...el.querySelectorAll<HTMLButtonElement>("[data-job=marketing] button")].find((b) => b.textContent === "Save")!.click();
    await settle();
    const [, args] = call.mock.calls.find(([cmd]) => cmd === "jobs_set")!;
    expect(args).toMatchObject({ job: "marketing", expect: 1 });
  });

  it("carries an edit with the change count it was made from, and saves against it", async () => {
    const el = jobsForm(project);
    await settle();
    editWords(el, "Only the Copywriter writes copy.");
    // Saving Engineering brings back someone else's change to Marketing.
    call.mockImplementation(async (cmd: string) =>
      cmd === "jobs_set" || cmd === "jobs_list" ? { ...structuredClone(saved), changes: { marketing: 2, engineering: 1 } } : null,
    );
    [...el.querySelectorAll<HTMLButtonElement>("[data-job=engineering] button")].find((b) => b.textContent === "Save")!.click();
    await settle();
    expect((await jobsCarried()).map((c) => [c.key, JSON.parse(c.text).base])).toEqual([["marketing", 1]]);
    [...el.querySelectorAll<HTMLButtonElement>("[data-job=marketing] button")].find((b) => b.textContent === "Save")!.click();
    await settle();
    const sets = call.mock.calls.filter(([cmd]) => cmd === "jobs_set").map(([, a]) => a as { job: string; expect: number });
    expect(sets.find((a) => a.job === "marketing")?.expect).toBe(1);
  });

  it("still carries a job a reload carried while the form was open and untouched", async () => {
    jobsForm(project);
    await settle();
    const { restore } = await import("../carry");
    const job = { ...structuredClone(saved.jobs.marketing), lead: "reed" };
    restore([{ project: "p", place: "jobs", key: "marketing", text: JSON.stringify({ job, base: 1 }) }]);
    expect((await jobsCarried()).map((c) => JSON.parse(c.text).job.lead)).toEqual(["reed"]);
  });

  it("keeps nothing of a form once the dialog closes", async () => {
    const el = jobsForm(project);
    await settle();
    editWords(el, "Changed and then closed.");
    (await import("./jobsDialog")).jobsFormClosed();
    expect(await jobsCarried()).toEqual([]);
  });
});
