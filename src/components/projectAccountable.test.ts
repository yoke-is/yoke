// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArciEntry } from "../arciPeople";

const choices: ArciEntry[] = ["Dan", { id: "m1", name: "Sam" }];
type Now = { name: string; id?: string; chosen: boolean };
let now: Now = { name: "Dan", chosen: false };
let version = 0;
let sent: unknown = null;
const call = vi.fn(async (cmd: string, args: { name?: string; member?: string | null; version?: number } = {}) => {
  if (cmd === "project_accountable") return { now, choices, version };
  if (cmd === "project_accountable_set") {
    if (args.version !== version) throw { kind: "invalid", message: "Someone changed who is Accountable since" };
    const before = now;
    now = args.member ? { name: args.name!, id: args.member, chosen: true } : { name: "Dan", chosen: false };
    version += 1;
    return { now, choices, version, before };
  }
  if (cmd === "room_accountable") return sent;
  return null;
});
vi.mock("../app", () => ({ call, render: vi.fn(), state: {} }));
vi.mock("../context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));

const p = { id: "p", name: "Yoke", folder: "/projects/yoke" } as never;
const settle = () => new Promise((r) => setTimeout(r));
const { projectAccountableHost, projectAccountableGuest, forgetProjectAccountable } = await import("./projectAccountable");

describe("the project's Accountable person in its details", () => {
  beforeEach(() => {
    forgetProjectAccountable();
    call.mockClear();
    now = { name: "Dan", chosen: false };
    version = 0;
    sent = null;
  });

  it("is the host by default, and the host can name someone else, then undo it", async () => {
    projectAccountableHost(p);
    await settle();
    let row = projectAccountableHost(p);
    const select = row.querySelector("select")!;
    expect(select.value).toBe("name:dan");
    expect(row.textContent).toContain("(project owner, by default)");
    select.value = "id:m1";
    select.dispatchEvent(new Event("change"));
    await settle();
    expect(call).toHaveBeenCalledWith("project_accountable_set", { id: "p", name: "Sam", member: "m1", version: 0 });
    row = projectAccountableHost(p);
    expect(row.querySelector("select")!.value).toBe("id:m1");
    expect(row.textContent).not.toContain("by default");
    [...row.querySelectorAll("button")].find((b) => b.textContent === "Undo")!.click();
    await settle();
    expect(call).toHaveBeenLastCalledWith("project_accountable_set", { id: "p", name: "", member: null, version: 1 });
    row = projectAccountableHost(p);
    expect(row.querySelector("select")!.value).toBe("name:dan");
    expect([...row.querySelectorAll("button")].some((b) => b.textContent === "Undo")).toBe(false);
  });

  it("says why a change was refused and shows who it is now", async () => {
    projectAccountableHost(p);
    await settle();
    const select = projectAccountableHost(p).querySelector("select")!;
    version = 3;
    now = { name: "Sam", id: "m1", chosen: true };
    select.value = "id:m1";
    select.dispatchEvent(new Event("change"));
    await settle();
    await settle();
    const row = projectAccountableHost(p);
    expect(row.querySelector("[role=alert]")!.textContent).toContain("Someone changed who is Accountable since");
    expect(row.querySelector("select")!.value).toBe("id:m1");
  });

  it("shows a name its owner's way in the picker, and saves it as recorded", async () => {
    choices.push({ id: "m2", name: "drodio" });
    try {
      projectAccountableHost(p);
      await settle();
      const select = projectAccountableHost(p).querySelector("select")!;
      expect([...select.options].map((o) => o.textContent)).toEqual(["Dan", "Sam", "DROdio"]);
      select.value = "id:m2";
      select.dispatchEvent(new Event("change"));
      await settle();
      expect(call).toHaveBeenCalledWith("project_accountable_set", { id: "p", name: "drodio", member: "m2", version: 0 });
    } finally {
      choices.pop();
    }
  });

  it("shows a guest who it is, read only", async () => {
    sent = { host: "Dan", project: { name: "Sam", id: "m1", chosen: true } };
    expect(projectAccountableGuest(p)).toEqual([]);
    await settle();
    await settle();
    const rows = projectAccountableGuest(p);
    expect(rows.map((r) => r.textContent)).toEqual(["Accountable", "Sam"]);
    expect(rows.some((r) => r.querySelector("select, button, input"))).toBe(false);
    expect(call).not.toHaveBeenCalledWith("project_accountable", expect.anything());
  });

  it("shows a guest no row when the host's Yoke doesn't send it", async () => {
    sent = { host: "Dan" };
    projectAccountableGuest(p);
    await settle();
    await settle();
    expect(projectAccountableGuest(p)).toEqual([]);
  });
});

describe("before the swarm is ready", () => {
  it("reads again at the next draw instead of showing the refusal", async () => {
    forgetProjectAccountable();
    call.mockImplementationOnce(async () => { throw { kind: "preparing", message: "This project's swarm is being prepared. Try again shortly." }; });
    projectAccountableHost(p);
    await settle();
    expect(projectAccountableHost(p).textContent).toBe("…");
    await settle();
    expect(projectAccountableHost(p).querySelector("select")).not.toBeNull();
  });
});

describe("a read that answers after a change", () => {
  it("never puts back who it was before the change", async () => {
    forgetProjectAccountable();
    now = { name: "Dan", chosen: false };
    version = 0;
    projectAccountableHost(p);
    await settle();
    let answerRead: (v: unknown) => void = () => {};
    // The next read is held until after the change is answered; it saw the project before it.
    call.mockImplementationOnce(() => new Promise((r) => { answerRead = r; }));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const select = projectAccountableHost(p).querySelector("select")!;
    select.value = "id:m1";
    select.dispatchEvent(new Event("change"));
    await settle();
    answerRead({ now: { name: "Dan", chosen: false }, choices, version: 0 });
    await settle();
    vi.restoreAllMocks();
    expect(projectAccountableHost(p).querySelector("select")!.value).toBe("id:m1");
  });
});

describe("Undo after someone else's change", () => {
  it("is gone once a read shows a newer change", async () => {
    forgetProjectAccountable();
    call.mockClear();
    now = { name: "Dan", chosen: false };
    version = 0;
    projectAccountableHost(p);
    await settle();
    const select = projectAccountableHost(p).querySelector("select")!;
    select.value = "id:m1";
    select.dispatchEvent(new Event("change"));
    await settle();
    expect([...projectAccountableHost(p).querySelectorAll("button")].some((b) => b.textContent === "Undo")).toBe(true);
    // Sam is renamed meanwhile, which the core counts as a change.
    now = { name: "Samuel", id: "m1", chosen: true };
    version = 2;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    projectAccountableHost(p);
    await settle();
    vi.restoreAllMocks();
    const row = projectAccountableHost(p);
    expect([...row.querySelectorAll("button")].some((b) => b.textContent === "Undo")).toBe(false);
    expect(call).not.toHaveBeenCalledWith("project_accountable_set", expect.objectContaining({ version: 2 }));
  });
});
