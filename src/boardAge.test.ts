// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardFilters, boardView, stopBoard } from "./board";
import type { Bead } from "./boardLogic";
import type { Project } from "./logic";
import { beads, room } from "./boardTestFixtures";

const proj: Project = { id: "p-age", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
const now = Date.parse("2026-12-17T20:00:00Z");
const ago = (ms: number) => new Date(now - ms).toISOString();
const HOUR = 3_600_000;
const task = (id: string, over: Partial<Bead>): Bead => ({ ...beads[0], id, title: id, status: "in_progress", assignee: "eng1", ...over });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  localStorage.clear();
});
afterEach(() => {
  stopBoard();
  vi.useRealTimers();
});

const host = (list: Bead[], comments: Record<string, string> = {}) => {
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return list;
    if (cmd === "bead_activity") return comments;
    return null;
  });
  const el = boardView(proj, call as never, false);
  document.body.append(el);
  return { el, call };
};
const age = (el: HTMLElement, id: string) => el.querySelector(`[data-bead-id="${id}"] .card-age`)?.textContent ?? null;
/** The filters beside the Board tab of the board shown for `project` (the host's by default). */
const filters = (project = "p-age") => boardFilters(project)!;
const staleButton = (project = "p-age") => filters(project).querySelector<HTMLButtonElement>('button[name="filter-stale"]');
/** Pick a "Not updated in" choice from its menu. */
const pickStale = (key: string, project = "p-age") => {
  staleButton(project)!.click();
  filters(project).querySelector<HTMLButtonElement>(`.board-filter-menu .filter-item[data-value="${key}"]`)!.click();
};
/** The first comment-time read answered: ages and the filter hold from here. */
const readDone = () => vi.waitFor(() => expect(filters().querySelector(".board-stale-reading")).toBeNull());
const shown = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(".lane-in_progress .card")].map((c) => c.dataset.beadId);

describe("an in-progress card's last update", () => {
  it("says how long since the task moved, its newest comment counted", async () => {
    const { el, call } = host(
      [task("t-old", { updated_at: ago(2 * 86_400_000) }), task("t-talked", { updated_at: ago(5 * HOUR) }), task("t-open", { status: "open", updated_at: ago(HOUR) })],
      { "t-talked": ago(21 * 60_000) },
    );
    await vi.waitFor(() => expect(age(el, "t-talked")).toBe("Last update 21 minutes ago"));
    expect(age(el, "t-old")).toBe("Last update 2 days ago");
    expect(age(el, "t-open"), "only in-progress cards say it").toBeNull();
    expect(call).toHaveBeenCalledWith("bead_activity", { id: "p-age", beads: ["t-old", "t-talked"] });
  });

  it("counts on by itself", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(now);
    const { el } = host([task("t-1", { updated_at: ago(17_000) })]);
    await vi.waitFor(() => expect(age(el, "t-1")).toBe("Last update 17 seconds ago"));
    vi.setSystemTime(now + 2 * 60_000);
    vi.advanceTimersByTime(5000);
    expect(age(el, "t-1")).toBe("Last update 2 minutes ago");
  });

  it("reads the same on a guest's board, from the comment time the host sent with the tasks", async () => {
    const list = [task("t-talked", { updated_at: ago(5 * HOUR) }), task("t-old", { updated_at: ago(2 * 86_400_000) })];
    const { el: hostEl } = host(list, { "t-talked": ago(21 * 60_000) });
    await vi.waitFor(() => expect(age(hostEl, "t-talked")).toBe("Last update 21 minutes ago"));
    const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? [{ ...list[0], last_comment: ago(21 * 60_000) }, { ...list[1], last_comment: null }] : null));
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(age(el, "t-talked")).toBe(age(hostEl, "t-talked")));
    expect(age(el, "t-old")).toBe(age(hostEl, "t-old"));
    expect(call, "a guest asks the owner's Mac nothing more").not.toHaveBeenCalledWith("bead_activity", expect.anything());
  });

  it("isn't on a guest's board when the host's Yoke sends no comment times: the age could be wrong", async () => {
    const call = vi.fn(async () => [task("t-1", { updated_at: ago(3 * 86_400_000) })]);
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="t-1"]')).not.toBeNull());
    expect(age(el, "t-1")).toBeNull();
    expect(staleButton(room.id)).toBeNull();
  });

  it("a task the host says has no comments counts from bd's update alone", async () => {
    const call = vi.fn(async () => [{ ...task("t-1", { updated_at: ago(2 * HOUR) }), last_comment: null }]);
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(age(el, "t-1")).toBe("Last update 2 hours ago"));
  });
});

describe("a guest's card for a task whose comments the host couldn't read", () => {
  const old = { updated_at: ago(3 * 86_400_000) };
  /** A guest's board of t-1 and t-2; `sent` is what the host's Yoke sends as each one's `last_comment`. */
  const guest = async (first: Bead["last_comment"][]) => {
    const store = { sent: first };
    const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? store.sent.map((last_comment, i) => ({ ...task(`t-${i + 1}`, old), last_comment })) : null));
    const el = boardView(room, call as never, true);
    document.body.append(el);
    await vi.waitFor(() => expect(shown(el)).not.toEqual([]));
    const send = async (next: Bead["last_comment"][]) => {
      store.sent = next;
      const before = call.mock.calls.length;
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(call.mock.calls.length).toBeGreaterThan(before));
      await new Promise((r) => setTimeout(r));
    };
    return { el, send };
  };

  it("keeps the time it had until the host can read them again", async () => {
    const { el, send } = await guest([ago(5 * HOUR), null]);
    expect(age(el, "t-1")).toBe("Last update 5 hours ago");
    // Twice: the time outlasts more than one list without it.
    for (const at of [2 * HOUR, HOUR]) {
      await send([false, ago(at)]);
      expect(age(el, "t-1"), "not the tracker's older update").toBe("Last update 5 hours ago");
    }
    expect(age(el, "t-2")).toBe("Last update 1 hour ago");
    await send([ago(60_000), false]);
    expect(age(el, "t-1")).toBe("Last update 1 minute ago");
    expect(age(el, "t-2")).toBe("Last update 1 hour ago");
  });

  it("keeps the age of a task that had no comments", async () => {
    const { el, send } = await guest([null, null]);
    await send([false, null]);
    expect(age(el, "t-1")).toBe("Last update 3 days ago");
  });

  it("shows none when it never had one, and the filter keeps the card and its menu", async () => {
    localStorage.setItem("yoke.board.stale.r1", JSON.stringify({ key: "week" }));
    const { el, send } = await guest([false, false]);
    expect(age(el, "t-1")).toBeNull();
    expect(shown(el)).toEqual(["t-1", "t-2"]);
    expect(staleButton(room.id)!.textContent).toBe("Not updated in:Over 1 week");
    await send([null, false]);
    expect(shown(el), "three days is known now").toEqual(["t-2"]);
  });
});

describe("In progress, not updated in", () => {
  it("over 1 day hides a card updated an hour ago and keeps the one stuck for two days", async () => {
    const { el } = host([task("t-hour", { updated_at: ago(HOUR) }), task("t-stuck", { updated_at: ago(2 * 86_400_000) })]);
    await vi.waitFor(() => expect(shown(el)).toEqual(expect.arrayContaining(["t-hour", "t-stuck"])));
    await readDone();
    pickStale("day");
    expect(shown(el)).toEqual(["t-stuck"]);
    expect(staleButton()!.textContent).toBe("Not updated in:Over 1 day");
    expect(el.querySelector(".lane-in_progress h3 span")?.textContent, "the count is what is shown").toBe("1");
    expect(JSON.parse(localStorage.getItem("yoke.board.stale.p-age")!)).toEqual({ key: "day" });
  });

  it("a comment an hour ago is movement: over 1 day hides that card too", async () => {
    // Picked earlier on this Mac: the board opens with it.
    localStorage.setItem("yoke.board.stale.p-age", JSON.stringify({ key: "day" }));
    const { el, call } = host([task("t-quiet", { updated_at: ago(3 * 86_400_000) }), task("t-stuck", { updated_at: ago(3 * 86_400_000) })], { "t-quiet": ago(HOUR) });
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_activity", expect.anything()));
    await vi.waitFor(() => expect(shown(el)).toEqual(["t-stuck"]));
    expect(staleButton()!.textContent).toBe("Not updated in:Over 1 day");
  });

  it("works on a guest's board too, a comment the host sent counting as movement", async () => {
    localStorage.setItem("yoke.board.stale.r1", JSON.stringify({ key: "day" }));
    const list = [
      { ...task("t-quiet", { updated_at: ago(3 * 86_400_000) }), last_comment: ago(HOUR) },
      { ...task("t-stuck", { updated_at: ago(3 * 86_400_000) }), last_comment: null },
    ];
    const el = boardView(room, (async (cmd: string) => (cmd === "beads_list" ? list : null)) as never, true);
    await vi.waitFor(() => expect(shown(el)).toEqual(["t-stuck"]));
    expect(staleButton(room.id)!.textContent).toBe("Not updated in:Over 1 day");
  });

  it("a chosen time: over 3 hours", async () => {
    const { el } = host([task("t-2h", { updated_at: ago(2 * HOUR) }), task("t-4h", { updated_at: ago(4 * HOUR) })]);
    await vi.waitFor(() => expect(shown(el).length).toBe(2));
    await readDone();
    pickStale("custom");
    // Over… keeps its menu open for the amount and unit.
    const amount = filters().querySelector<HTMLInputElement>('.board-filter-menu input[name="stale-amount"]')!;
    amount.value = "3";
    amount.dispatchEvent(new Event("change"));
    expect(filters().querySelector<HTMLSelectElement>('.board-filter-menu select[name="stale-unit"]')!.value).toBe("hours");
    expect(shown(el)).toEqual(["t-4h"]);
    expect(staleButton()!.textContent).toBe("Not updated in:3 hours");
  });

  it("leaves an epic its tasks put in In progress: it has no age of its own", async () => {
    localStorage.setItem("yoke.board.stale.p-age", JSON.stringify({ key: "day" }));
    const epic: Bead = { ...beads[0], id: "e-1", title: "e-1", issue_type: "epic", status: "open", updated_at: ago(HOUR) };
    const { el } = host([epic, task("t-hour", { parent: "e-1", updated_at: ago(HOUR) }), task("t-stuck", { parent: "e-1", updated_at: ago(2 * 86_400_000) })]);
    await vi.waitFor(() => expect(shown(el)).toEqual(["e-1", "t-stuck"]));
    expect(el.querySelector(".lane-in_progress .more")?.textContent, "only the task counts as hidden").toBe("1 hidden by the filter");
  });

  it("says how many it hides, rather than that the lane is empty", async () => {
    localStorage.setItem("yoke.board.stale.p-age", JSON.stringify({ key: "day" }));
    const { el } = host([task("t-hour", { updated_at: ago(HOUR) })]);
    await vi.waitFor(() => expect(el.querySelector(".lane-in_progress .more")?.textContent).toBe("1 hidden by the filter"));
    expect(el.querySelector(".lane-in_progress .lane-empty")).toBeNull();
    expect(shown(el)).toEqual([]);
  });

  it("a chosen amount that isn't above 0 leaves the last one standing and says it again", async () => {
    localStorage.setItem("yoke.board.stale.p-age", JSON.stringify({ key: "custom", amount: 3, unit: "hours" }));
    const { el } = host([task("t-2h", { updated_at: ago(2 * HOUR) }), task("t-4h", { updated_at: ago(4 * HOUR) })]);
    await vi.waitFor(() => expect(shown(el)).toEqual(["t-4h"]));
    staleButton()!.click();
    const amount = filters().querySelector<HTMLInputElement>('.board-filter-menu input[name="stale-amount"]')!;
    amount.value = "0";
    amount.dispatchEvent(new Event("change"));
    expect(amount.value).toBe("3");
    expect(shown(el)).toEqual(["t-4h"]);
    // A unit picked while the amount is bad doesn't stand either: the fields show what holds.
    amount.value = "1.5";
    const unit = filters().querySelector<HTMLSelectElement>('.board-filter-menu select[name="stale-unit"]')!;
    unit.value = "days";
    unit.dispatchEvent(new Event("change"));
    expect([amount.value, unit.value]).toEqual(["3", "hours"]);
    expect(shown(el)).toEqual(["t-4h"]);
    expect(JSON.parse(localStorage.getItem("yoke.board.stale.p-age")!)).toEqual({ key: "custom", amount: 3, unit: "hours" });
  });

  it("keeps a half-typed amount, and the focus in it, when a poll redraws the board", async () => {
    const list = [task("t-2h", { updated_at: ago(2 * HOUR) }), task("t-4h", { updated_at: ago(4 * HOUR) })];
    const { el } = host(list);
    document.body.append(filters());
    await vi.waitFor(() => expect(shown(el).length).toBe(2));
    await readDone();
    pickStale("custom");
    const amount = filters().querySelector<HTMLInputElement>('input[name="stale-amount"]')!;
    amount.focus();
    amount.value = "12";
    // Someone moves a task: the next poll's list differs, so the board draws again.
    list.push(task("t-new", { updated_at: ago(5 * HOUR) }));
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(shown(el)).toContain("t-new"));
    const again = filters().querySelector<HTMLInputElement>('input[name="stale-amount"]')!;
    expect(again, "the filters were drawn anew").not.toBe(amount);
    expect([again.value, document.activeElement === again]).toEqual(["12", true]);
  });

  it("closes an open menu on Escape from anywhere, and when focus tabs out of it", async () => {
    const { el } = host([task("t-1", { updated_at: ago(HOUR) })]);
    document.body.append(filters());
    await vi.waitFor(() => expect(shown(el)).toEqual(["t-1"]));
    const open = () => filters().querySelector(".board-filter-menu");
    staleButton()!.click();
    expect(open()).not.toBeNull();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(open()).toBeNull();

    staleButton()!.click();
    const item = filters().querySelector<HTMLElement>(".filter-item")!;
    item.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: el.querySelector<HTMLElement>(".card")! }));
    expect(open()).toBeNull();
    // Focus moving within the filters leaves it open.
    staleButton()!.click();
    filters().querySelector<HTMLElement>(".filter-item")!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: staleButton() }));
    expect(open()).not.toBeNull();
  });

  it("stops listening for clicks and keys once the board is stopped", async () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    try {
      const { el } = host([task("t-1", { updated_at: ago(HOUR) })]);
      await vi.waitFor(() => expect(shown(el)).toEqual(["t-1"]));
      // The board's own: added in the capture phase.
      const mine = add.mock.calls.filter(([type, , capture]) => (type === "click" || type === "keydown") && capture === true);
      expect(mine.map(([type]) => type)).toEqual(expect.arrayContaining(["click", "keydown"]));
      stopBoard();
      for (const [type, fn] of mine) expect(remove).toHaveBeenCalledWith(type, fn, true);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  it("hands focus back to its button once a choice is made", async () => {
    const { el } = host([task("t-1", { updated_at: ago(HOUR) })]);
    document.body.append(filters());
    await vi.waitFor(() => expect(shown(el)).toEqual(["t-1"]));
    await readDone();
    const before = staleButton()!;
    pickStale("hour");
    expect(document.activeElement).toBe(staleButton());
    expect(document.activeElement, "the button was drawn anew").not.toBe(before);
  });
});

describe("reading comment times", () => {
  it("draws no age and holds the filter until the first read answers, and says it is reading", async () => {
    localStorage.setItem("yoke.board.stale.p-age", JSON.stringify({ key: "day" }));
    let answer: (v: Record<string, string>) => void = () => {};
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [task("t-talked", { updated_at: ago(3 * 86_400_000) }), task("t-stuck", { updated_at: ago(3 * 86_400_000) })];
      if (cmd === "bead_activity") return new Promise<Record<string, string>>((r) => (answer = r));
      return null;
    });
    const el = boardView(proj, call as never, false);
    document.body.append(el);
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_activity", expect.anything()));
    expect(shown(el), "no filter on a guess").toEqual(["t-talked", "t-stuck"]);
    expect(age(el, "t-talked"), "no age from updated_at alone").toBeNull();
    expect(filters().textContent).toContain("Reading last updates…");
    answer({ "t-talked": ago(HOUR) });
    await vi.waitFor(() => expect(shown(el)).toEqual(["t-stuck"]));
    expect(age(el, "t-stuck")).toBe("Last update 3 days ago");
    expect(filters().textContent).not.toContain("Reading");
  });

  it("says when the read failed, and the next poll's answer ends the wait", async () => {
    let fail = true;
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [task("t-1", { updated_at: ago(HOUR) })];
      if (cmd === "bead_activity") return fail ? Promise.reject(new Error("bd failed")) : {};
      return null;
    });
    const el = boardView(proj, call as never, false);
    document.body.append(el);
    await vi.waitFor(() => expect(filters().querySelector(".board-stale-reading")?.textContent).toBe("Couldn't read last updates. Trying again…"));
    expect(age(el, "t-1")).toBeNull();
    fail = false;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(age(el, "t-1")).toBe("Last update 1 hour ago"));
    await readDone();
  });

  it("an answer with no comments ends the reading too", async () => {
    const { el } = host([task("t-1", { updated_at: ago(HOUR) })]);
    await vi.waitFor(() => expect(age(el, "t-1")).toBe("Last update 1 hour ago"));
    expect(filters().textContent).not.toContain("Reading");
  });

  it("ends the reading when nothing is in progress", async () => {
    host([task("t-open", { status: "open" })]);
    await readDone();
  });

  it("once per list version, one read at a time", async () => {
    let version = "v1";
    let answer: (v: Record<string, string>) => void = () => {};
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return { version, beads: [task("t-1", { updated_at: ago(3 * HOUR) })] };
      if (cmd === "bead_activity") return new Promise<Record<string, string>>((r) => (answer = r));
      return null;
    });
    const el = boardView(proj, call as never, false);
    document.body.append(el);
    const reads = () => call.mock.calls.filter(([c]) => c === "bead_activity").length;
    await vi.waitFor(() => expect(reads()).toBe(1));
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(call.mock.calls.filter(([c]) => c === "beads_list").length).toBe(2));
    expect(reads(), "not while one is still reading").toBe(1);
    answer({ "t-1": ago(HOUR) });
    await vi.waitFor(() => expect(age(el, "t-1")).toBe("Last update 1 hour ago"));
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(call.mock.calls.filter(([c]) => c === "beads_list").length).toBe(3));
    expect(reads(), "the same list: the times already read stand").toBe(1);
    version = "v2";
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(reads()).toBe(2));
  });

  describe("when one task's comments can't be read", () => {
    /** A board whose list stays at one version while `answers` says what each task's read gives. */
    const reading = async (list: Bead[], answers: Record<string, string | null> | null) => {
      const store = { version: "v1", list, answers };
      const call = vi.fn(async (cmd: string) => {
        if (cmd === "beads_list") return { version: store.version, beads: store.list };
        if (cmd === "bead_activity") return store.answers ? { ...store.answers } : Promise.reject(new Error("bd failed"));
        return null;
      });
      const el = boardView(proj, call as never, false);
      document.body.append(el);
      const count = (cmd: string) => call.mock.calls.filter(([c]) => c === cmd).length;
      const poll = async () => {
        const before = count("beads_list");
        window.dispatchEvent(new Event("focus"));
        await vi.waitFor(() => expect(count("beads_list")).toBe(before + 1));
        await new Promise((r) => setTimeout(r));
      };
      await vi.waitFor(() => expect(count("bead_activity")).toBe(1));
      await new Promise((r) => setTimeout(r));
      return { el, store, poll, reads: () => count("bead_activity") };
    };
    const old = { updated_at: ago(3 * 86_400_000) };

    it("keeps the time the card had, and shows the new one on a later poll of the same list", async () => {
      const { el, store, poll, reads } = await reading([task("t-1", old), task("t-2", old)], { "t-1": ago(5 * HOUR), "t-2": ago(2 * HOUR) });
      expect(age(el, "t-1")).toBe("Last update 5 hours ago");
      store.version = "v2";
      store.answers = { "t-1": null, "t-2": ago(HOUR) };
      await poll();
      expect(reads()).toBe(2);
      expect(age(el, "t-1"), "not bd's older update").toBe("Last update 5 hours ago");
      expect(age(el, "t-2"), "the others' times are taken").toBe("Last update 1 hour ago");
      store.answers = { "t-1": ago(60_000), "t-2": ago(HOUR) };
      await poll();
      expect(age(el, "t-1")).toBe("Last update 1 minute ago");
      await poll();
      expect(reads(), "all read: the same list isn't asked about again").toBe(3);
    });

    it("gives a card with no earlier time no age, and the filter keeps it", async () => {
      localStorage.setItem("yoke.board.stale.p-age", JSON.stringify({ key: "week" }));
      const { el, store, poll } = await reading([task("t-1", old), task("t-2", { updated_at: ago(9 * 86_400_000) }), task("t-3", old)], { "t-1": null });
      await vi.waitFor(() => expect(shown(el)).toEqual(["t-1", "t-2"]));
      expect(age(el, "t-1")).toBeNull();
      expect(age(el, "t-2")).toBe("Last update 9 days ago");
      await poll();
      expect(shown(el), "nor after a second failed read").toEqual(["t-1", "t-2"]);
      expect(age(el, "t-1")).toBeNull();
      store.answers = { "t-1": ago(HOUR) };
      await poll();
      expect(shown(el)).toEqual(["t-2"]);
    });

    it("keeps the age of a card that had no comments when its first one can't be read", async () => {
      const { el, store, poll } = await reading([task("t-1", old), task("t-2", old)], { "t-2": ago(HOUR) });
      store.version = "v2";
      for (const at of [2 * HOUR, HOUR]) {
        store.answers = { "t-1": null, "t-2": ago(at) };
        await poll();
        expect(age(el, "t-1")).toBe("Last update 3 days ago");
      }
      store.answers = { "t-1": ago(60_000), "t-2": ago(HOUR) };
      await poll();
      expect(age(el, "t-1")).toBe("Last update 1 minute ago");
    });

    it("gives an unknown age as soon as the task is found to have no comments", async () => {
      const { el, store, poll } = await reading([task("t-1", old), task("t-2", old)], { "t-1": null, "t-2": ago(HOUR) });
      expect(age(el, "t-1")).toBeNull();
      store.answers = { "t-2": ago(HOUR) };
      await poll();
      expect(age(el, "t-1")).toBe("Last update 3 days ago");
    });

    it("waits for the next poll to ask again, even when one came during the read", async () => {
      let answer: (v: Record<string, string | null>) => void = () => {};
      const call = vi.fn(async (cmd: string) => {
        if (cmd === "beads_list") return { version: "v1", beads: [task("t-1", old), task("t-2", old)] };
        if (cmd === "bead_activity") return new Promise<Record<string, string | null>>((r) => (answer = r));
        return null;
      });
      const el = boardView(proj, call as never, false);
      document.body.append(el);
      const count = (cmd: string) => call.mock.calls.filter(([c]) => c === cmd).length;
      await vi.waitFor(() => expect(count("bead_activity")).toBe(1));
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(count("beads_list")).toBe(2));
      await new Promise((r) => setTimeout(r));
      answer({ "t-1": null, "t-2": ago(HOUR) });
      await vi.waitFor(() => expect(age(el, "t-2")).toBe("Last update 1 hour ago"));
      expect(count("bead_activity")).toBe(1);
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(count("bead_activity")).toBe(2));
    });

    it("says the read failed while no task's could be read", async () => {
      const { el, store, poll } = await reading([task("t-1", old), task("t-2", old)], { "t-1": null, "t-2": null });
      expect(filters().querySelector(".board-stale-reading")?.textContent).toBe("Couldn't read last updates. Trying again…");
      expect(age(el, "t-1")).toBeNull();
      store.answers = { "t-1": ago(HOUR), "t-2": null };
      await poll();
      expect(age(el, "t-1")).toBe("Last update 1 hour ago");
      expect(filters().querySelector(".board-stale-reading")).toBeNull();
    });

    const warning = () => filters().querySelector(".board-stale-reading")?.textContent ?? null;
    const FAILED = "Couldn't read last updates. Trying again…";

    it("says so too beside a task that has no comments to read, which keeps its age", async () => {
      const { el, store, poll } = await reading([task("t-1", old), task("t-2", old), task("t-none", { updated_at: ago(HOUR) })], { "t-1": null, "t-2": null });
      expect(warning()).toBe(FAILED);
      expect(age(el, "t-1")).toBeNull();
      expect(age(el, "t-none")).toBe("Last update 1 hour ago");
      await poll();
      expect(warning(), "nor does a second failed read end it").toBe(FAILED);
      store.answers = { "t-1": null, "t-2": ago(HOUR) };
      await poll();
      expect(warning(), "one was read").toBeNull();
      expect(age(el, "t-1")).toBeNull();
    });

    it("says so when the reads stop working while a card still has no age, and not once each has one", async () => {
      const { el, store, poll } = await reading([task("t-1", old), task("t-2", old)], { "t-1": null, "t-2": ago(HOUR) });
      expect(warning()).toBeNull();
      store.answers = { "t-1": null, "t-2": null };
      await poll();
      expect(warning()).toBe(FAILED);
      expect(age(el, "t-2")).toBe("Last update 1 hour ago");
      store.answers = { "t-1": null, "t-2": ago(HOUR) };
      await poll();
      expect(warning(), "the same times as before, but read").toBeNull();
      store.answers = null;
      await poll();
      expect(warning(), "the whole read failed").toBe(FAILED);
      store.answers = { "t-1": null, "t-2": ago(HOUR) };
      await poll();
      expect(warning()).toBeNull();
      store.answers = { "t-1": ago(HOUR), "t-2": ago(HOUR) };
      await poll();
      store.version = "v2";
      store.answers = { "t-1": null, "t-2": null };
      await poll();
      expect(warning(), "every card keeps the time it had").toBeNull();
      expect(age(el, "t-1")).toBe("Last update 1 hour ago");
    });

    it("gives a task that appears before anything was read no age, and the filter keeps it", async () => {
      localStorage.setItem("yoke.board.stale.p-age", JSON.stringify({ key: "week" }));
      const { el, store, poll } = await reading([task("t-1", old)], { "t-1": null });
      store.version = "v2";
      store.list = [task("t-1", old), task("t-new", { updated_at: ago(HOUR) })];
      store.answers = null;
      await poll();
      expect(shown(el).sort()).toEqual(["t-1", "t-new"]);
      expect(age(el, "t-new")).toBeNull();
      expect(warning()).toBe(FAILED);
    });

    it("gives a task that appears while reads fail after a good one the warning, not an older time", async () => {
      localStorage.setItem("yoke.board.stale.p-age", JSON.stringify({ key: "week" }));
      const before = task("t-1", { updated_at: ago(9 * 86_400_000) });
      const { el, store, poll } = await reading([before], {});
      expect(age(el, "t-1")).toBe("Last update 9 days ago");
      store.version = "v2";
      store.list = [before, task("t-new", { updated_at: ago(HOUR) })];
      store.answers = null;
      for (let i = 0; i < 2; i++) {
        await poll();
        expect(shown(el).sort(), "the filter keeps it").toEqual(["t-1", "t-new"]);
        expect(age(el, "t-new")).toBeNull();
        expect(age(el, "t-1")).toBe("Last update 9 days ago");
        expect(warning()).toBe(FAILED);
      }
      store.answers = { "t-new": ago(60_000) };
      await poll();
      expect(warning()).toBeNull();
      expect(shown(el)).toEqual(["t-1"]);
      pickStale("any");
      expect(age(el, "t-new")).toBe("Last update 1 minute ago");
    });

    it("gives a task that appears no age until its comments are read", async () => {
      let list = [task("t-1", old)];
      let answer: (v: Record<string, string | null>) => void = () => {};
      const call = vi.fn(async (cmd: string) => {
        if (cmd === "beads_list") return { version: `v${list.length}`, beads: list };
        if (cmd === "bead_activity") return new Promise<Record<string, string | null>>((r) => (answer = r));
        return null;
      });
      const el = boardView(proj, call as never, false);
      document.body.append(el);
      const reads = () => call.mock.calls.filter(([c]) => c === "bead_activity").length;
      await vi.waitFor(() => expect(reads()).toBe(1));
      answer({});
      await vi.waitFor(() => expect(age(el, "t-1")).toBe("Last update 3 days ago"));
      list = [...list, task("t-new", old)];
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(reads()).toBe(2));
      expect(shown(el).sort()).toEqual(["t-1", "t-new"]);
      expect(age(el, "t-new")).toBeNull();
      expect(warning(), "nothing has failed").toBeNull();
      answer({});
      await vi.waitFor(() => expect(age(el, "t-new"), "it has no comments").toBe("Last update 3 days ago"));
    });

    it.each([
      ["a task that isn't in progress", { status: "open" }],
      ["an epic in progress", { issue_type: "epic" }],
    ])("doesn't say so for %s: its card shows no age", async (_, over) => {
      const { el, store, poll, reads } = await reading([task("t-1", old), task("t-other", over)], { "t-1": ago(HOUR) });
      store.version = "v2";
      store.answers = null;
      await poll();
      expect(reads()).toBe(2);
      expect(age(el, "t-1")).toBe("Last update 1 hour ago");
      expect(warning()).toBeNull();
    });

    it("stops saying so once the card it was about has left In progress", async () => {
      const none = task("t-none", { updated_at: ago(HOUR) });
      const { el, store, poll } = await reading([task("t-1", old), none], { "t-1": null });
      expect(warning()).toBe(FAILED);
      store.version = "v2";
      store.list = [none];
      store.answers = null;
      await poll();
      expect(age(el, "t-none")).toBe("Last update 1 hour ago");
      expect(warning()).toBeNull();
    });
  });
});
