import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { joinLive, keepLive, leaveLive, liveIn, liveOffered, onLive, setLiveSource, talkOf, type LiveEvent } from "./liveTalk";
import { observeStop, resumed, stopped } from "./stopSignal";

let tell: (e: LiveEvent) => void;
let leave: ReturnType<typeof vi.fn<() => void>>;
const picture = (src = "data:image/png;base64,AA") => ({ kind: "picture" as const, src, alt: "a map" });
const made = (id: string, title = "Map"): LiveEvent => ({ type: "made", id, agent: "Wren", title, content: picture() });

beforeEach(() => {
  observeStop(false);
  leave = vi.fn();
  setLiveSource({ offered: (p) => p !== "closed", join: async (_p, t) => { tell = t; return { leave }; } });
});
afterEach(() => setLiveSource(null));

it("offers no talk without a source, or where the source has none", () => {
  expect([liveOffered("a"), liveOffered("closed")]).toEqual([true, false]);
  setLiveSource(null);
  expect(liveOffered("a")).toBe(false);
});

it("keeps each thing in its place as versions come, and what was finished after the talk", async () => {
  await joinLive("a");
  expect([talkOf("a").state, liveIn()]).toEqual(["on", "a"]);
  tell({ type: "people", people: [{ id: "p", name: "Priya" }] });
  tell({ type: "speaking", who: "p" });
  tell({ type: "making", id: "map", agent: "Wren", title: "Map" });
  tell(made("map"));
  tell(made("plan", "Plan"));
  tell({ type: "making", id: "map", agent: "Wren", title: "Map" });
  tell({ type: "making", id: "poster", agent: "Wren", title: "Poster" });
  const on = talkOf("a");
  expect(on.works.map((w) => [w.id, w.version, w.making, !!w.content])).toEqual([["map", 1, true, true], ["plan", 1, false, true], ["poster", 0, true, false]]);
  expect([on.speaking, on.latest]).toEqual(["p", "plan"]);
  tell(made("map"));
  expect([talkOf("a").works[0].version, talkOf("a").latest]).toEqual([2, "map"]);
  tell({ type: "ended" });
  const over = talkOf("a");
  expect([over.state, over.people, over.speaking, liveIn()]).toEqual(["off", [], null, null]);
  expect(over.works.map((w) => [w.id, w.making])).toEqual([["map", false], ["plan", false]]);
  expect(leave).toHaveBeenCalledOnce();
});

it("hears nothing more once left", async () => {
  await joinLive("a");
  leaveLive();
  tell(made("map"));
  expect([talkOf("a").works, leave.mock.calls.length]).toEqual([[], 1]);
});

it("leaves when everything stops, and joins nothing until it resumes", async () => {
  await joinLive("a");
  stopped();
  expect([liveIn(), talkOf("a").state, leave.mock.calls.length]).toEqual([null, "off", 1]);
  await joinLive("a");
  expect([liveIn(), talkOf("a").problem]).toEqual([null, "Stopped. Resume before talking."]);
  resumed();
  expect(talkOf("a").problem).toBeNull();
});

it("leaves a talk it was still joining when everything stopped", async () => {
  let answer!: (c: { leave(): void }) => void;
  setLiveSource({ offered: () => true, join: () => new Promise((r) => { answer = r; }) });
  const joining = joinLive("a");
  expect(talkOf("a").state).toBe("joining");
  stopped();
  answer({ leave });
  await joining;
  expect([talkOf("a").state, liveIn(), leave.mock.calls.length]).toEqual(["off", null, 1]);
});

it("is in one talk at a time", async () => {
  await joinLive("a");
  await joinLive("b");
  expect([liveIn(), talkOf("b").state]).toEqual(["a", "off"]);
});

it("says when it couldn't join, and can try again", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  setLiveSource({ offered: () => true, join: vi.fn().mockRejectedValueOnce(new Error("no server")).mockResolvedValue({ leave }) });
  await joinLive("a");
  expect([talkOf("a").state, talkOf("a").problem, liveIn(), log.mock.calls.length]).toEqual(["off", "Couldn't join. Try again.", null, 1]);
  await joinLive("a");
  expect([talkOf("a").state, talkOf("a").problem]).toEqual(["on", null]);
  log.mockRestore();
});

it("leaves and forgets the talk of a project this person can no longer see", async () => {
  await joinLive("a");
  tell(made("map"));
  keepLive((id) => id === "a");
  expect([liveIn(), talkOf("a").works.length]).toEqual(["a", 1]);
  keepLive((id) => id !== "a");
  expect([liveIn(), talkOf("a").works, leave.mock.calls.length]).toEqual([null, [], 1]);
});

it("tells of each change", async () => {
  const seen: string[] = [];
  const off = onLive((p) => seen.push(`${p} ${talkOf(p).state}`));
  await joinLive("a");
  leaveLive();
  off();
  await joinLive("a");
  expect(seen).toEqual(["a joining", "a on", "a off"]);
});
