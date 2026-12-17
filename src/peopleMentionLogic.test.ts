import { describe, expect, it } from "vitest";
import { mentionsAny, personMentions } from "./peopleMentionLogic";

const handles = (people: Parameters<typeof personMentions>[1], taken: string[] = []) =>
  personMentions("p", people, taken).map((m) => [m.handle, m.label]);

describe("personMentions", () => {
  it("offers a first name, then the whole name", () => {
    expect(handles([{ name: "Mark Smith" }, { name: "Mary" }])).toEqual([
      ["Mark", "Mark Smith"],
      ["Mark-Smith", "Mark Smith"],
      ["Mary", "Mary"],
    ]);
  });

  it("gives a first name two people share to neither", () => {
    expect(handles([{ name: "Sam Ortiz" }, { name: "sam lee" }])).toEqual([
      ["Sam-Ortiz", "Sam Ortiz"],
      ["sam-lee", "sam lee"],
    ]);
  });

  it("leaves an agent's or Concierge's handle to them", () => {
    expect(handles([{ name: "Atlas Jones" }, { name: "AD" }], ["atlas", "AD"])).toEqual([["Atlas-Jones", "Atlas Jones"]]);
  });

  it("lists a person once, marking the viewer, and skips names with nothing to mention by", () => {
    const got = personMentions("p", [{ name: "Ana Lee" }, { name: "ana lee", self: true }, { name: "  " }, { name: "Émile" }], []);
    expect(got.map((m) => [m.handle, m.person.self])).toEqual([
      ["Ana", true],
      ["Ana-Lee", true],
      ["Emile", undefined],
    ]);
  });
});

describe("personMentions with punctuated names", () => {
  it("takes the first word as written, and no one-letter handle", () => {
    expect(handles([{ name: "Sean O'Brien" }, { name: "O'Brien" }, { name: "J. Smith" }, { name: "J.R. Ewing" }])).toEqual([
      ["Sean", "Sean O'Brien"],
      ["Sean-O-Brien", "Sean O'Brien"],
      ["O-Brien", "O'Brien"],
      ["J-Smith", "J. Smith"],
      ["J-R", "J.R. Ewing"],
      ["J-R-Ewing", "J.R. Ewing"],
    ]);
  });
});

describe("mentionsAny", () => {
  it("finds a handle written outside code, in any case", () => {
    expect(mentionsAny("Can @mark look?", ["Mark", "Mark-Smith"])).toBe(true);
    expect(mentionsAny("Ask @Mark-Smith.", ["Mark", "Mark-Smith"])).toBe(true);
    expect(mentionsAny("`@Mark` is a handle", ["Mark"])).toBe(false);
    expect(mentionsAny("mail mark@example.com", ["Mark"])).toBe(false);
    expect(mentionsAny("@Mark", [])).toBe(false);
  });
});
