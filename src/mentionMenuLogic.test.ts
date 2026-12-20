import { describe, expect, it } from "vitest";
import { GROUP_ROWS, matchesWords, menuGroups, menuRows, shortDate, stepRow, type MentionItem, type MentionKind } from "./mentionMenuLogic";

const row = (kind: MentionKind, name: string): MentionItem => ({ kind, name, detail: "", insert: `${name} ` });
const rows = (kind: MentionKind, n: number) => Array.from({ length: n }, (_, i) => row(kind, `${kind}${i}`));

describe("the @ menu's groups", () => {
  it("keeps the eight groups in order whatever order they come in, and hides empty ones", () => {
    const groups = menuGroups({
      projects: [row("projects", "Site")],
      memories: [row("memories", "mem-1")],
      library: [row("library", "Brief")],
      tasks: [row("tasks", "task-1")],
      epics: [row("epics", "epic-1")],
      chats: [],
      agents: [row("agents", "@sous")],
      people: [row("people", "@Ana")],
    });
    expect(groups.map((g) => g.title)).toEqual(["People", "Agents", "Epics", "Tasks", "Library", "Memories", "Projects"]);
  });

  it("cuts a long group to its first few rows and counts the rest, until it is opened", () => {
    const [cut] = menuGroups({ tasks: rows("tasks", 9) });
    expect(cut.items.map((i) => i.name)).toEqual(["tasks0", "tasks1", "tasks2", "tasks3"]);
    expect(cut.more).toBe(9 - GROUP_ROWS);
    const [open] = menuGroups({ tasks: rows("tasks", 9) }, new Set(["tasks"]));
    expect(open.items).toHaveLength(9);
    expect(open.more).toBe(0);
  });

  it("shows the one row a '1 more' would hide", () => {
    const [g] = menuGroups({ library: rows("library", GROUP_ROWS + 1) });
    expect(g.items).toHaveLength(GROUP_ROWS + 1);
    expect(g.more).toBe(0);
  });

  it("lists rows for the keyboard across groups, each group's 'N more' after its rows", () => {
    const list = menuRows(menuGroups({ people: rows("people", 1), tasks: rows("tasks", 7) }));
    expect(list.map((r) => ("item" in r ? r.item.name : `+${r.count} ${r.more}`))).toEqual(["people0", "tasks0", "tasks1", "tasks2", "tasks3", "+3 tasks"]);
  });

  it("steps through the rows and wraps at both ends", () => {
    expect(stepRow(0, 1, 3)).toBe(1);
    expect(stepRow(2, 1, 3)).toBe(0);
    expect(stepRow(0, -1, 3)).toBe(2);
    expect(stepRow(0, 1, 0)).toBe(0);
  });
});

describe("matching what was typed", () => {
  it("matches the start of any word, without case or accents", () => {
    expect(matchesWords("road", "Roadmap notes")).toBe(true);
    expect(matchesWords("NOTES", "Roadmap notes")).toBe(true);
    expect(matchesWords("jose", "José's brief")).toBe(true);
    expect(matchesWords("map", "Roadmap notes")).toBe(false);
    expect(matchesWords("lib-01", "Other", "lib-01ABC")).toBe(true);
    expect(matchesWords("", "anything")).toBe(true);
  });
});

describe("a row's date", () => {
  const now = new Date(2026, 11, 17, 15, 0).getTime();
  it("says Today, Yesterday, a day this year, or a day with its year", () => {
    expect(shortDate(new Date(2026, 11, 17, 1, 0).getTime(), now)).toBe("Today");
    expect(shortDate(new Date(2026, 11, 16, 23, 0).getTime(), now)).toBe("Yesterday");
    expect(shortDate(new Date(2026, 2, 4).getTime(), now)).toBe("Mar 4");
    expect(shortDate(new Date(2025, 2, 4).getTime(), now)).toBe("Mar 4, 2025");
  });
});
