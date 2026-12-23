import { expect, it } from "vitest";
import { filedPosts } from "./filedPostLogic";
import { turns, type Turn } from "./thread";
import { ONLY_GENERAL, type ChannelsView } from "./channelsLogic";

const ask = { id: "ask", at: 2 };
const ids = ["yoke-abc", "yoke-def"];
const view: ChannelsView = { channels: [{ id: "general", name: "General", at: 0 }, { id: "product", name: "Product", at: 0 }], placed: { ask: "product", secret: "secret", same: "product" } };
const post = (id: string, at: number, text: string): Turn => turns([{ type: "posted", id, at, text, file: `${id}.md` }])[0];

it("keeps the first readable explanation per task, with one link per post", () => {
  const posts = [post("public", 3, "task-abc and task-def"), post("secret", 4, "task-def"), post("newer", 5, "task-abc")];
  expect(filedPosts(ask, ids, posts, view).map(p => p.id)).toEqual(["public"]);
  expect(filedPosts(ask, ids, [...posts, post("both", 6, "task-abc and task-def")], view).map(p => p.id)).toEqual(["public"]);
  expect(filedPosts(ask, ids, [post("one", 3, "task-abc"), post("two", 4, "task-def")], view).map(p => p.id)).toEqual(["one", "two"]);
});

it("does not advertise an unknown channel as General", () => {
  expect(filedPosts(ask, ids, [post("secret", 4, "task-abc")], view)).toEqual([]);
});

it("uses later posts outside the ask channel, excluding deleted ones and ordinary replies", () => {
  const ordinary = { ...post("reply", 5, "task-abc"), posted: false };
  const deleted = { ...post("deleted", 6, "task-abc"), deleted: true };
  expect(filedPosts(ask, ids, [post("early", 1, "task-abc"), post("same", 4, "task-abc"), ordinary, deleted], view)).toEqual([]);
});

it("does not treat hidden markers or unrelated task names as an explanation", () => {
  expect(filedPosts(ask, ids, [post("hidden", 3, "A note <!-- yoke:note task-abc -->"), post("other", 4, "task-xyz")], view)).toEqual([]);
});

it("waits for channel placement before advertising a different channel", () => {
  expect(filedPosts(ask, ids, [post("public", 3, "task-abc")], ONLY_GENERAL)).toEqual([]);
});

it("keeps the first explanation when a later routine update mentions the task", () => {
  expect(filedPosts(ask, ids, [post("explanation", 3, "task-abc simplifies onboarding"), post("status", 8, "task-abc merged")], view).map(p => p.id)).toEqual(["explanation"]);
});
