// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { boardView, stopBoard } from "./board";
import { hiddenByKindText, readBoardKinds, toggleBoardKind } from "./boardKindsLogic";
import { beads, room } from "./boardTestFixtures";

beforeEach(() => localStorage.clear());
afterEach(() => stopBoard());

describe("the Board's Show: Epics, Tasks choice", () => {
  it("reads a saved choice, and shows both when there is none or it would show nothing", () => {
    expect(readBoardKinds(null)).toEqual({ epics: true, tasks: true });
    expect(readBoardKinds("tasks")).toEqual({ epics: true, tasks: true });
    expect(readBoardKinds({ epics: false })).toEqual({ epics: false, tasks: true });
    expect(readBoardKinds({ tasks: false })).toEqual({ epics: true, tasks: false });
    expect(readBoardKinds({ epics: false, tasks: false })).toEqual({ epics: true, tasks: true });
  });

  it("keeps the last kind shown", () => {
    expect(toggleBoardKind({ epics: true, tasks: true }, "epics")).toEqual({ epics: false, tasks: true });
    expect(toggleBoardKind({ epics: false, tasks: true }, "tasks")).toEqual({ epics: false, tasks: true });
    expect(toggleBoardKind({ epics: false, tasks: true }, "epics")).toEqual({ epics: true, tasks: true });
  });

  it("names what a lane holds out of sight", () => {
    const epic = { ...beads[0], issue_type: "epic" };
    expect(hiddenByKindText([])).toBeNull();
    expect(hiddenByKindText([epic])).toBe("1 epic hidden");
    expect(hiddenByKindText([beads[0], beads[0]])).toBe("2 tasks hidden");
    expect(hiddenByKindText([epic, epic, beads[0]])).toBe("2 epics and 1 task hidden");
  });
});

describe("the Board's Epics and Tasks checkboxes", () => {
  const epic = { ...beads[0], id: "e-1", title: "Voice", issue_type: "epic" };
  const kid = { ...beads[0], id: "e-1.1", title: "Mic access", parent: "e-1" };
  const loose = { ...beads[0], id: "t-1", title: "Blue button" };
  const lane = (el: HTMLElement) => el.querySelector<HTMLElement>('.lane[data-column="backlog"]')!;
  const ids = (el: HTMLElement) => [...lane(el).querySelectorAll<HTMLElement>(".card")].map((c) => c.dataset.beadId);
  const box = (el: HTMLElement, kind: string) => el.querySelector<HTMLInputElement>(`.board-kinds [name="show-${kind}"]`)!;
  const draw = async () => {
    const el = boardView(room, vi.fn(async () => [epic, kid, loose]) as never, true);
    document.body.append(el);
    await vi.waitFor(() => expect(lane(el)?.querySelectorAll(".card")).toHaveLength(3));
    return el;
  };
  const flip = (el: HTMLElement, kind: string) => {
    const b = box(el, kind);
    b.checked = !b.checked;
    b.dispatchEvent(new Event("change"));
  };

  it("show epics and tasks at first, and each hides its kind from the lanes, saying how many", async () => {
    const el = await draw();
    expect(ids(el).sort()).toEqual(["e-1", "e-1.1", "t-1"]);
    expect(box(el, "epics").checked && box(el, "tasks").checked).toBe(true);

    flip(el, "epics");
    expect(ids(el).sort()).toEqual(["e-1.1", "t-1"]);
    expect(lane(el).querySelector("h3 span")!.textContent).toContain("2");
    expect(lane(el).textContent).toContain("1 epic hidden");
    // Tasks is the one left, so it can't be unticked.
    expect(box(el, "tasks").disabled).toBe(true);

    flip(el, "epics");
    flip(el, "tasks");
    expect(ids(el)).toEqual(["e-1"]);
    expect(lane(el).textContent).toContain("2 tasks hidden");
    // What agents may claim is still counted: hiding tasks doesn't make them unclaimable.
    expect(lane(el).querySelector(".lane-claimable")!.textContent).toBe("2 claimable now");
    expect(box(el, "epics").disabled).toBe(true);
    expect(box(el, "tasks").disabled).toBe(false);
  });

  it("never hide a task or epic waiting on its person", async () => {
    const asks = { ...beads[0], id: "t-2", title: "Approve the copy", labels: ["needs-you"] };
    const askingEpic = { ...beads[0], id: "e-2", title: "Pricing", issue_type: "epic", labels: ["needs-you"] };
    // Done, it no longer waits on anyone, so it hides with its kind.
    const answered = { ...beads[0], id: "t-3", title: "Approved", status: "closed", labels: ["needs-you"] };
    const el = boardView(room, vi.fn(async () => [epic, kid, loose, asks, askingEpic, answered]) as never, true);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelectorAll(".lane .card")).toHaveLength(6));
    flip(el, "tasks");
    expect(el.querySelector('.lane [data-bead-id="t-2"]')).not.toBeNull();
    expect(el.querySelector('.lane [data-bead-id="t-3"]')).toBeNull();
    // The kept one isn't counted among the hidden.
    expect(lane(el).textContent).toContain("2 tasks hidden");
    flip(el, "tasks");
    flip(el, "epics");
    expect(el.querySelector('.lane [data-bead-id="e-2"]')).not.toBeNull();
    expect(el.querySelector('.lane [data-bead-id="e-1"]')).toBeNull();
  });

  it("show both when the saved choice can't be read", async () => {
    localStorage.setItem("yoke.board.kinds." + room.id, "{not json");
    const el = await draw();
    expect(box(el, "epics").checked && box(el, "tasks").checked).toBe(true);
  });

  it("keep the choice for the project when the Board opens again", async () => {
    flip(await draw(), "tasks");
    stopBoard();
    document.body.innerHTML = "";
    const el = await (async () => {
      const again = boardView(room, vi.fn(async () => [epic, kid, loose]) as never, true);
      document.body.append(again);
      await vi.waitFor(() => expect(lane(again)?.querySelectorAll(".card")).toHaveLength(1));
      return again;
    })();
    expect(ids(el)).toEqual(["e-1"]);
    expect(box(el, "tasks").checked).toBe(false);
  });

  it("an epic in a lane is a white stack of cards with its mini board; a task's is one plain card", async () => {
    const el = await draw();
    const epic = lane(el).querySelector<HTMLElement>('[data-bead-id="e-1"]')!;
    expect(epic.className).toBe("card epic-card");
    expect(epic.querySelector(".epic-board")).not.toBeNull();
    expect(lane(el).querySelector('[data-bead-id="t-1"]')!.className).toBe("card");
    const css = readFileSync(`${__dirname}/board.css`, "utf8");
    expect(css).toMatch(/\.board-view \.card\.epic-card \{[^}]*box-shadow: 0 0 0 1px var\(--edge\), 3px 3px 0 0 #fff, 3px 3px 0 1px var\(--edge\);/);
    expect(css).not.toMatch(/\.card\.epic-card[^{]*\{[^}]*background:\s*var\(--ink/);
  });
});

describe("the Tasks checkbox with the In progress stale filter", () => {
  it("counts the tasks the stale filter held back among those hidden, with no second line for them", async () => {
    const now = Date.now();
    const proj = { id: "p-kinds", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
    localStorage.setItem("yoke.board.stale." + proj.id, JSON.stringify({ key: "hour" }));
    const working = (id: string, ms: number) => ({ ...beads[0], id, title: id, status: "in_progress", assignee: "eng1", updated_at: new Date(now - ms).toISOString() });
    const list = [working("t-old", 2 * 86_400_000), working("t-new", 60_000)];
    const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? list : cmd === "bead_activity" ? {} : null));
    const el = boardView(proj, call as never, false);
    document.body.append(el);
    const lane = () => el.querySelector<HTMLElement>(".lane-in_progress")!;
    await vi.waitFor(() => expect(lane().textContent).toContain("1 hidden by the filter"));
    const tasks = el.querySelector<HTMLInputElement>('.board-kinds [name="show-tasks"]')!;
    tasks.checked = false;
    tasks.dispatchEvent(new Event("change"));
    expect(lane().querySelectorAll(".card")).toHaveLength(0);
    expect(lane().textContent).toContain("2 tasks hidden");
    expect(lane().textContent).not.toContain("hidden by the filter");
    expect(lane().textContent).not.toContain("Nothing here");
  });
});
