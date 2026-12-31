import { describe, expect, it } from "vitest";
import { mentionAuthor, mentionsAny, personMentions, spacedNameRuns, sentPeople, type Person } from "./peopleMentionLogic";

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

  it("keeps two people of one whole name apart, numbered alike on every Mac", () => {
    const host = { id: "u9", name: "Ana Lee", host: true };
    const [a, b] = [{ id: "m1", name: "Ana Lee" }, { id: "m2", name: "ana lee" }];
    for (const people of [[host, a, b], [b, a, host], [a, { ...host, self: true }, b]]) {
      const got = personMentions("p", people, []);
      expect(Object.fromEntries(got.map((m) => [m.person.id, m.handle]))).toEqual({ u9: "Ana-Lee", m1: "Ana-Lee-2", m2: "ana-lee-3" });
    }
    // A number someone else's name already has is passed over.
    expect(handles([a, b, { id: "m3", name: "Ana Lee 2" }])).toContainEqual(["ana-lee-3", "ana lee"]);
    // The numbered handle reads as one whole mention, in Chinese too.
    const wei = personMentions("p", [{ id: "m1", name: "李雷" }, { id: "m2", name: "李雷" }], []);
    expect(wei.map((m) => m.handle)).toEqual(["李雷", "李雷-2"]);
    expect(mentionsAny("问 @李雷-2 吧", ["李雷-2"])).toBe(true);
    expect(mentionsAny("问 @李雷-2 吧", ["李雷"])).toBe(false);
  });

  it("gives two people of one name the same handles in every window, Viewers included", () => {
    const mark = (id: string) => ({ id, name: "Mark Smith" });
    const all = [mark("m1"), mark("m2"), { id: "m3", name: "Lee" }];
    const handlesById = (people: Person[]) => Object.fromEntries(personMentions("p", people, []).map((m) => [m.person.id, m.handle]));
    const want = { u1: "Dana", m1: "Mark-Smith", m2: "Mark-Smith-2", m3: "Lee" };
    const host = { id: "u1", name: "Dana", host: true };
    expect(handlesById([{ ...host, self: true }, ...all])).toEqual(want);
    // How many of the three may be Accountable; the rest are Viewers, as the host's app sends them.
    for (const [choices, viewers] of [[[], all], [[all[1]], [all[0], all[2]]], [all, []]] as [Person[], Person[]][]) {
      const sent = { host: "danas-mac", people: ["danas-mac"], choices: ["danas-mac", ...choices], viewers };
      for (const me of all) expect(handlesById([host, { ...me, self: true }, ...sentPeople(sent, { member: me.id, name: me.name }, { id: "u1", named: true })]), `${me.id}, ${viewers.length} Viewers`).toEqual(want);
    }
  });

  it("lists the same member once, whatever name each copy has", () => {
    expect(handles([{ id: "m1", name: "Kim" }, { id: "m1", name: "Kim Park" }])).toEqual([["Kim", "Kim"]]);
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
  it("takes the first name up to its first mark, and no one-letter handle", () => {
    expect(handles([{ name: "Sean O'Brien" }, { name: "O'Brien" }, { name: "J.R. Ewing" }, { name: "Jean-Luc Picard" }])).toEqual([
      ["Sean", "Sean O'Brien"],
      ["Sean-O-Brien", "Sean O'Brien"],
      ["O-Brien", "O'Brien"],
      ["J-R-Ewing", "J.R. Ewing"],
      ["Jean", "Jean-Luc Picard"],
      ["Jean-Luc-Picard", "Jean-Luc Picard"],
    ]);
  });

  it("gives a whole name to its owner over someone else's first name, in any order", () => {
    const people = [{ name: "Bo Jones" }, { name: "Bo" }];
    expect(handles(people)).toEqual([["Bo-Jones", "Bo Jones"], ["Bo", "Bo"]]);
    expect(handles([...people].reverse())).toEqual([["Bo", "Bo"], ["Bo-Jones", "Bo Jones"]]);
  });
});

describe("personMentions with names outside the Latin alphabet", () => {
  it("keeps every letter of a name, dropping only accents from Latin ones", () => {
    expect(handles([{ name: "李雷" }, { name: "Łukasz Nowak" }, { name: "प्रिया शर्मा" }, { name: "Ольга Иванова" }, { name: "Zoë" }])).toEqual([
      ["李雷", "李雷"],
      ["Łukasz", "Łukasz Nowak"],
      ["Łukasz-Nowak", "Łukasz Nowak"],
      ["प्रिया", "प्रिया शर्मा"],
      ["प्रिया-शर्मा", "प्रिया शर्मा"],
      ["Ольга", "Ольга Иванова"],
      ["Ольга-Иванова", "Ольга Иванова"],
      ["Zoe", "Zoë"],
    ]);
  });

  it("leaves out letters no one script owns, as the Hawaiian ʻokina", () => {
    expect(handles([{ name: "ʻOlina Kahale" }, { name: "Iolani ʻAukai" }])).toEqual([
      ["Olina", "ʻOlina Kahale"],
      ["Olina-Kahale", "ʻOlina Kahale"],
      ["Iolani", "Iolani ʻAukai"],
      ["Iolani-Aukai", "Iolani ʻAukai"],
    ]);
    expect(mentionsAny("ask @ʻOlina now", ["Olina"])).toBe(true);
    expect(mentionsAny("ask @Olina now", ["Olina"])).toBe(true);
    expect(mentionsAny("@Iolani-ʻAukai", ["Iolani-Aukai"])).toBe(true);
  });

  it("joins a Chinese or Korean name across its space, and splits a word where its script changes", () => {
    expect(handles([{ name: "李 雷" }, { name: "김 민수" }, { name: "Annaさん" }])).toEqual([
      ["李雷", "李 雷"],
      ["김민수", "김 민수"],
      ["Anna", "Annaさん"],
      ["Anna-さん", "Annaさん"],
    ]);
    expect(handles([{ name: "\u0645\u06cc\u200c\u0646\u0627" }])).toEqual([["\u0645\u06cc\u200c\u0646\u0627", "\u0645\u06cc\u200c\u0646\u0627"]]);
    expect(mentionsAny("@\u0645\u06cc\u200c\u0646\u0627 look", ["\u0645\u06cc\u200c\u0646\u0627"])).toBe(true);
  });
});

describe("spacedNameRuns", () => {
  const mark = { person: { name: "Mark Ku" } }, smith = { person: { name: "Mark Smith" } }, mary = { person: { name: "Mary Anne Lee" } };
  const runs = (text: string) => spacedNameRuns(text, [mark, smith, mary, { person: { name: "DROdio" } }]).map((r) => (typeof r === "string" ? r : [r.text, r.mention.person.name]));
  it("finds people's whole names written with spaces, whoever shares a first name", () => {
    expect(runs("@Mark Ku, and @mark   smith: look")).toEqual([["@Mark Ku", "Mark Ku"], ", and ", ["@mark   smith", "Mark Smith"], ": look"]);
    expect(runs("(@Mary Anne Lee.)")).toEqual(["(", ["@Mary Anne Lee", "Mary Anne Lee"], ".)"]);
  });
  it("leaves first names, other words, addresses and one-word names alone", () => {
    expect(runs("@Mark Kurt and @Mark")).toEqual(["@Mark Kurt and @Mark"]);
    expect(runs("mail me@Mark Ku")).toEqual(["mail me@Mark Ku"]);
    expect(runs("@Mark\nKu")).toEqual(["@Mark\nKu"]);
    expect(runs("@DROdio hi")).toEqual(["@DROdio hi"]);
    // Punctuation that can be part of an address or path comes before no mention.
    expect(runs("done.@Mark Ku")).toEqual(["done.@Mark Ku"]);
  });
  it("finds them without the @ too when asked, over a line break, without accents and with either apostrophe", () => {
    const people = ["Zoë Ku", "Mary O'Neil"].map((name) => ({ person: { name } }));
    const found = (text: string) => spacedNameRuns(text, people, true).flatMap((r) => (typeof r === "string" ? [] : [r.text]));
    expect(found("Zoë Ku's, a/zoe ku, @Zoe\nKu, Mary O’Neil; not Zoë Kurt, Zoë or AZoë Ku")).toEqual(["Zoë Ku", "zoe ku", "@Zoe\nKu", "Mary O’Neil"]);
  });
  it("leaves a whole name two people share to their handles", () => {
    const twin = { person: { name: "mark ku" } };
    expect(spacedNameRuns("@Mark Ku hi", [mark, twin]).map((r) => (typeof r === "string" ? r : r.text))).toEqual(["@Mark Ku hi"]);
    expect(spacedNameRuns("@Mark Ku hi", [mark, mark])).toEqual([{ text: "@Mark Ku", mention: mark }, " hi"]);
  });
});

describe("mentionsAny", () => {
  it("finds a handle in any script", () => {
    expect(mentionsAny("Can @李雷 look?", ["李雷"])).toBe(true);
    expect(mentionsAny("Ask @ольга.", ["Ольга"])).toBe(true);
    expect(mentionsAny("Ask @Łukasz-Nowak.", ["Łukasz", "Łukasz-Nowak"])).toBe(true);
    expect(mentionsAny("@Lukasz, look", ["Łukasz"])).toBe(true);
    expect(mentionsAny("@Zoë!", ["Zoe"])).toBe(true);
    expect(mentionsAny("hi @田中-さくら, look", ["田中-さくら"])).toBe(true);
    expect(mentionsAny("@李-Lei", ["李-Lei"])).toBe(true);
    expect(mentionsAny("спроси @Mark-а", ["Mark", "Mark-Smith"])).toBe(true);
    expect(mentionsAny("@田中-さくら", ["田中", "田中-さくら"])).toBe(true);
  });

  it("reaches every person by their whole name when their names mix scripts", () => {
    const people = [{ name: "田中 さくら" }, { name: "田中 ゆき" }, { name: "李 Lei" }, { name: "あい子" }];
    for (const m of personMentions("p", people, [])) {
      expect(mentionsAny(`ping @${m.handle} please`, [m.handle]), m.handle).toBe(true);
    }
    expect(handles(people).map(([h]) => h)).toEqual(["田中-さくら", "田中-ゆき", "李-Lei", "あい", "あい-子"]);
  });

  it("finds a handle written outside code, in any case", () => {
    expect(mentionsAny("Can @mark look?", ["Mark", "Mark-Smith"])).toBe(true);
    expect(mentionsAny("Ask @Mark-Smith.", ["Mark", "Mark-Smith"])).toBe(true);
    expect(mentionsAny("`@Mark` is a handle", ["Mark"])).toBe(false);
    expect(mentionsAny("mail mark@example.com", ["Mark"])).toBe(false);
    expect(mentionsAny("@Mark", [])).toBe(false);
  });
});

describe("whose side panel a person's mention opens", () => {
  it("on the host's Mac: the host for the person at this Mac, a room member by id", () => {
    expect(mentionAuthor({ name: "Ana Lee", self: true }, false)).toEqual({ name: "Ana Lee", role: "host" });
    expect(mentionAuthor({ id: "m1", name: "Mark Smith" }, false)).toEqual({ id: "m1", name: "Mark Smith", role: "guest" });
  });
  it("none for someone without an id who isn't the viewer, and none in a guest's window", () => {
    expect(mentionAuthor({ name: "Sam" }, false)).toBeNull();
    expect(mentionAuthor({ name: "Ana Lee", self: true }, true)).toBeNull();
    expect(mentionAuthor({ id: "m1", name: "Mark Smith" }, true)).toBeNull();
  });
});
