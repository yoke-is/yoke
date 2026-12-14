import { expect, it } from "vitest";
import { unwrapPills } from "./pillParens";

const pill = { pill: "task-kvgl.5" };
const show = (runs: (typeof pill | string)[]) => runs.map((r) => (typeof r === "string" ? r : `[${r.pill}]`)).join("");

it("drops the parentheses around a lone pill without doubling the space", () => {
  expect(show(unwrapPills(["speed (", pill, ")."]))).toBe("speed [task-kvgl.5].");
  expect(show(unwrapPills(["(", pill, ") opens it"]))).toBe("[task-kvgl.5] opens it");
  expect(show(unwrapPills(["see ( ", pill, " ) now"]))).toBe("see [task-kvgl.5] now");
});

it("joins split text runs before looking for the parentheses", () => {
  expect(show(unwrapPills(["speed ", "(", pill, ")", "."]))).toBe("speed [task-kvgl.5].");
});

it("keeps parentheses that hold more than the pill", () => {
  expect(show(unwrapPills(["(see ", pill, ")"]))).toBe("(see [task-kvgl.5])");
  expect(show(unwrapPills(["(", pill, ", ", pill, ")"]))).toBe("([task-kvgl.5], [task-kvgl.5])");
  expect(show(unwrapPills(["a (b) ", pill, " c"]))).toBe("a (b) [task-kvgl.5] c");
  expect(show(unwrapPills(["call f(", pill, ")"]))).toBe("call f([task-kvgl.5])");
  expect(show(unwrapPills(["(", pill, ")s"]))).toBe("([task-kvgl.5])s");
});
