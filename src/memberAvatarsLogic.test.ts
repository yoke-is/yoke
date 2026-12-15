import { describe, expect, it } from "vitest";
import { AVATAR_MAX, avatarRow, initials } from "./memberAvatarsLogic";

describe("initials", () => {
  it("takes the first and last word's first letters, upper-cased", () => {
    expect(initials("Sam Ortiz")).toBe("SO");
    expect(initials("ada mary lovelace")).toBe("AL");
    expect(initials("  Bo ")).toBe("B");
    expect(initials("")).toBe("?");
    expect(initials("Élodie Ångström")).toBe("ÉÅ");
  });
});

describe("avatarRow", () => {
  const m = (i: number, admitted = true) => ({ id: `u${i}`, name: `Person ${i}`, admitted });
  it("shows only admitted members: someone still waiting isn't in the project yet", () => {
    expect(avatarRow([m(1), m(2, false)]).shown.map((x) => x.id)).toEqual(["u1"]);
  });
  it("counts the members past the limit in one overflow, by name", () => {
    const row = avatarRow(Array.from({ length: AVATAR_MAX + 2 }, (_, i) => m(i)));
    expect(row.shown).toHaveLength(AVATAR_MAX);
    expect(row.more).toEqual([`Person ${AVATAR_MAX}`, `Person ${AVATAR_MAX + 1}`]);
  });
});
