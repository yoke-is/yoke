// @vitest-environment happy-dom
import { onUsed } from "../called";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../logic";
import { jobsForm } from "./jobsDialog";

const { call, isGuestIn, admittedOwner, owner, state } = vi.hoisted(() => ({
  owner: { name: null as string | null },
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
vi.mock("../role", async () => {
  const { ownerWords } = await import("../ownerWords");
  return { isGuestIn, admittedOwner, callOwner: (text: string, id: string) => ownerWords(text, id === "p" ? owner.name : null) };
});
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
    expect(el.textContent).toContain("Only the project owner and Admins can change these.");
    expect(el.textContent).toContain("Marketing, rules version 1");
    expect(el.textContent).toContain("Lead: vale · Workers: reed, fern");
    expect(el.textContent).toContain("Only the Copywriter writes marketing copy. (stops work: tasks labelled copy, only copywriter)");
    expect(el.querySelector("[data-job=engineering]")?.textContent).toContain("Not turned on.");
    expect(el.querySelectorAll("input, textarea, select")).toHaveLength(0);
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual([]);
  });

  it("calls the owner by name to those who can only read, once it is known", async () => {
    isGuestIn.mockReturnValue(true);
    admittedOwner.mockReturnValue(null);
    owner.name = "DROdio";
    try {
      const el = jobsForm(project);
      await settle();
      expect(el.querySelector(".help")!.textContent).toBe("Only DROdio and Admins can change these.");
    } finally {
      owner.name = null;
    }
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
    const counted: string[] = [];
    onUsed((f) => counted.push(f));
    call.mockImplementation(async () => ({ ...structuredClone(saved), changes: { marketing: 2 } }));
    save.click();
    await settle();
    expect(counted).toEqual(["job_changed"]);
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
    const counted: string[] = [];
    onUsed((f) => counted.push(f));
    [...el.querySelectorAll<HTMLButtonElement>("[data-job=marketing] button")].find((b) => b.textContent === "Save")!.click();
    await settle();
    expect(counted).toEqual([]);
    const job = el.querySelector("[data-job=marketing]")!;
    expect(job.textContent).toContain("Nothing changed.");
    expect([...job.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Undo");
  });

  it("doesn't say agents left the project while none are running", async () => {
    isGuestIn.mockReturnValue(true);
    admittedOwner.mockReturnValue({} as never);
    call.mockImplementation(async (cmd: string) => (cmd === "jobs_list" ? structuredClone(saved) : null));
    const before = state.status.get("p");
    state.status.set("p", { kind: "agents_closed", message: "" } as never);
    try {
      const el = jobsForm(project);
      await settle();
      expect(el.querySelector<HTMLSelectElement>('[aria-label="Marketing lead"]')!.value).toBe("vale");
      expect(el.textContent).not.toContain("not in this project now");
      const alone = structuredClone(saved);
      alone.jobs.marketing.workers = [];
      call.mockImplementation(async (cmd: string) => (cmd === "jobs_list" ? structuredClone(alone) : null));
      const none = jobsForm(project);
      await settle();
      expect(none.textContent).toContain("Agents can't be listed right now.");
      expect(none.textContent).not.toContain("No other agents to add.");
    } finally {
      state.status.set("p", before!);
    }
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
