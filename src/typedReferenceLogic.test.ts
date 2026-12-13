import { expect, it } from "vitest";
import { beadIdsIn } from "./boardLogic";
import { splitBeadIds, mayNameBeads } from "./thread";
it("resolves typed aliases to canonical ids for rendering and filed-work detection", () => {
 const known=new Set(["yoke-760w","yoke-760w.1"]);
 expect(beadIdsIn("task-760w.1, epic-760w, yoke-760w.1",known)).toEqual(["yoke-760w.1","yoke-760w"]);
 expect(splitBeadIds("See task-760w.1.",known)).toEqual([{text:"See ",bead:false},{text:"yoke-760w.1",bead:true},{text:".",bead:false}]);
 expect(mayNameBeads("task-abcd",known)).toBe(true);
 expect(mayNameBeads("epic-760w",known)).toBe(false);
});
it("does not guess ambiguous aliases or link parts of longer ids and URLs",()=>{
 const known=new Set(["yoke-one","demo-one","yoke-760w"]);
 expect(beadIdsIn("task-one epic-one task-760w-extra https://example.com/task-760w",known)).toEqual([]);
});

it("does not suppress filing warnings for ordinary task prose or source paths", () => {
 const known=["yoke-760w", "yoke-760w.1"];
 for (const text of ["task-based", "task-runner.ts", "epic-scale", "https://x/task-foo", "src/task-760w.ts"]) expect(mayNameBeads(text,known)).toBe(false);
 expect(beadIdsIn("Filed:task-760w.1",known)).toEqual(["yoke-760w.1"]);
});

it("resolves a known child independently of whether its parent is loaded", () => {
  expect(beadIdsIn("task-760w.1 and epic-760w", ["yoke-760w.1"])).toEqual(["yoke-760w.1"]);
});
