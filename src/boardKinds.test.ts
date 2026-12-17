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
    // The epic list beside the lanes stays: it's how the Board is narrowed to one epic.
    expect(el.querySelector('.epics [data-epic="e-1"]')).not.toBeNull();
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

  it("an epic in a lane is a dark card; a task's stays white", async () => {
    const el = await draw();
    expect(lane(el).querySelector('[data-bead-id="e-1"]')!.className).toBe("card epic-card");
    expect(lane(el).querySelector('[data-bead-id="t-1"]')!.className).toBe("card");
    const css = readFileSync(`${__dirname}/board.css`, "utf8");
    expect(css).toMatch(/\.board-view \.card\.epic-card\s*\{[^}]*background:\s*var\(--ink/);
    expect(css).toMatch(/\.board-view \.card\.epic-card \.t\s*\{[^}]*color:\s*#fff/);
  });
});
