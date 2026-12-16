import { describe, expect, it } from "vitest";
import { libraryRef, libraryRefsIn, refState, splitLibraryRefs, withLibraryRef } from "./libraryRefLogic";

const A = "01JFAB12CD34EF56GH78JK90MN";
const B = "01JFZZ12CD34EF56GH78JK90MN";

describe("splitLibraryRefs", () => {
  it("finds a reference in prose and keeps the words around it", () => {
    expect(splitLibraryRefs(`See lib-${A}, then reply.`)).toEqual([{ text: "See " }, { text: `lib-${A}`, item: A }, { text: ", then reply." }]);
  });

  it("finds a reference at the start, at the end and twice", () => {
    expect(splitLibraryRefs(`lib-${A} and lib-${B}`).filter((r) => r.item).map((r) => r.item)).toEqual([A, B]);
  });

  it("leaves text without a well-formed id alone", () => {
    for (const t of ["lib-1", `lib-${A.toLowerCase()}`, `lib-${A}X`, `mylib-${A}`, `lib-${A.slice(0, 25)}`, `lib-${A.slice(0, 25)}U`]) {
      expect(splitLibraryRefs(t)).toEqual([{ text: t }]);
    }
  });

  it("gives back empty text as nothing", () => {
    expect(splitLibraryRefs("")).toEqual([]);
  });
});

describe("libraryRefsIn", () => {
  it("lists each item once, in order", () => {
    expect(libraryRefsIn(`lib-${B} lib-${A} lib-${B}`)).toEqual([B, A]);
  });
});

describe("withLibraryRef", () => {
  it("adds the reference after the words, ready for more", () => {
    expect(withLibraryRef("", libraryRef(A))).toBe(`lib-${A} `);
    expect(withLibraryRef("Look at", libraryRef(A))).toBe(`Look at lib-${A} `);
    expect(withLibraryRef("Look at   ", libraryRef(A))).toBe(`Look at lib-${A} `);
    expect(withLibraryRef("Notes:\n", libraryRef(A))).toBe(`Notes:\nlib-${A} `);
  });
});

describe("refState", () => {
  const items = [{ id: A }];
  const reads = (started: number, applied: number, failed = false) => ({ started, applied, failed });
  it("finds a listed item", () => {
    expect(refState(items, A, undefined, reads(1, 1))).toEqual({ kind: "found", item: items[0] });
  });
  it("waits while the list is read", () => {
    expect(refState("loading", A, undefined, reads(1, 0))).toEqual({ kind: "loading" });
  });
  it("never calls an item removed when the list couldn't be read", () => {
    expect(refState("error", A, 1, reads(2, 0))).toEqual({ kind: "unknown" });
  });
  it("reads the list again before calling a missing item removed", () => {
    expect(refState(items, B, undefined, reads(1, 1))).toEqual({ kind: "recheck", read: true });
    // The read it started (2) is under way: wait, don't start another.
    expect(refState(items, B, 1, reads(2, 1))).toEqual({ kind: "recheck", read: false });
    expect(refState(items, B, 1, reads(2, 2))).toEqual({ kind: "removed" });
  });
  it("doesn't trust a read that started before the item went missing", () => {
    // Read 2 was under way when the item was found missing; its list can't prove it's gone.
    expect(refState(items, B, 2, reads(2, 2))).toEqual({ kind: "recheck", read: true });
    expect(refState(items, B, 2, reads(3, 3))).toEqual({ kind: "removed" });
  });
  it("stops asking, and says nothing either way, when the read again fails", () => {
    expect(refState(items, B, 1, reads(2, 1, true))).toEqual({ kind: "unknown" });
  });
});
