import { expect, it } from "vitest";
import { addedLine, groupIdeas, rowTime, type Idea } from "./ideasLogic";

const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const now = at(23, 14);
const idea = (id: string, over: Partial<Idea> = {}): Idea => ({ id, title: id, words: "", by: "Ana Lee", created_at: new Date(at(20, 9)).toISOString(), comments: 0, set_aside: false, ...over });
const quiet = () => ({ messages: 0, last: null });

it("groups ideas by what happened to them, the latest first, and leaves out an empty group", () => {
  const ideas = [idea("new"), idea("drawn", { comments: 1 }), idea("said"), idea("aside", { comments: 3, set_aside: true })];
  const groups = groupIdeas(ideas, (id) => (id === "said" ? { messages: 2, last: at(23, 13) } : quiet()));
  expect(groups.map((g) => [g.title, g.rows.map((r) => [r.idea.id, r.entries])])).toEqual([
    ["Being discussed", [["said", 2], ["drawn", 1]]],
    ["New", [["new", 0]]],
    ["Set aside", [["aside", 3]]],
  ]);
  expect(groupIdeas([idea("new")], quiet).map((g) => g.title)).toEqual(["New"]);
});

it("says when something last happened to an idea", () => {
  expect([at(23, 14), at(23, 13, 48), at(23, 12), at(22, 9), at(19, 9)].map((t) => rowTime(t, now))).toEqual(["now", "12 min", "2 h", "Yesterday", "Dec 19"]);
});

it("says who added an idea and when, as far as it knows", () => {
  expect(addedLine(idea("a", { created_at: new Date(at(23, 9)).toISOString() }), now)).toBe("added by Ana Lee today");
  expect(addedLine(idea("a"), now)).toBe("added by Ana Lee on Dec 20");
  expect(addedLine(idea("a", { by: null, created_at: null }), now)).toBe("added");
});
