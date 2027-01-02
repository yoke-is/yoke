// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { noteOpenProject, recentProjects, resetRecentProjects } from "./recentProjects";

beforeEach(() => {
  localStorage.clear();
  resetRecentProjects();
});

it("lists the projects opened last, newest first, and counts the one a launch starts on once it is left", () => {
  noteOpenProject("a");
  expect(recentProjects()).toEqual([]);
  noteOpenProject("b");
  noteOpenProject("b");
  noteOpenProject("c");
  expect(recentProjects()).toEqual(["c", "b", "a"]);
  noteOpenProject("a");
  expect(recentProjects()).toEqual(["a", "c", "b"]);
});

it("reads a saved list that isn't one as empty", () => {
  for (const bad of ["{", "{}", "null", "[1]"]) {
    localStorage.setItem("yoke.recentProjects", bad);
    expect(recentProjects()).toEqual([]);
  }
});
