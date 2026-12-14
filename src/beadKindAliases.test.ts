import { expect, it } from "vitest";
import { beadReferences } from "./beadReferenceLogic";
import { mayNameBeads } from "./thread";

it.each(["bug", "feature", "chore"])("resolves %s aliases including child ids without trusting unknown or ambiguous suffixes", kind => {
  const text = `${kind}-xzzf.10`;
  expect(beadReferences(text, ["yoke-xzzf.10"])).toEqual([{ text, id: "yoke-xzzf.10", at: 0 }]);
  expect(beadReferences(text, ["yoke-xzzf.10", "demo-xzzf.10"])).toEqual([]);
  expect(beadReferences(`${kind}-missing /${text}/file ${text}.ts`, ["yoke-xzzf.10"])).toEqual([]);
  expect(mayNameBeads(`${kind}-123`, [])).toBe(false);
  expect(mayNameBeads(`${kind}-123`, [`${kind}-456`])).toBe(true);
});
