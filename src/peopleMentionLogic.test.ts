import { describe, expect, it } from "vitest";
import { mentionAuthor, mentionsAny, personMentions, spacedNameRuns } from "./peopleMentionLogic";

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

  it("counts a whole name written with a space for that person alone", () => {
    const named = (text: string, ...names: string[]) => {
      const people = personMentions("p", names.map((name) => ({ name })), []);
      return names.filter((name) => mentionsAny(text, people.filter((m) => m.person.name === name).map((m) => m.handle), people));
    };
    expect(named("@Sam Rivera can you look?", "Sam Rivera", "Sam Lee")).toEqual(["Sam Rivera"]);
    expect(named("thanks @sam  lee.", "Sam Rivera", "Sam Lee")).toEqual(["Sam Lee"]);
    expect(named("@Sam-Rivera and @Sam Lee", "Sam Rivera", "Sam Lee")).toEqual(["Sam Rivera", "Sam Lee"]);
    // Someone called just Sam, or a shorter whole name, isn't the one named.
    expect(named("@Sam Rivera can you look?", "Sam Rivera", "Sam")).toEqual(["Sam Rivera"]);
    expect(named("@Mary Anne Lee: look", "Mary Anne", "Mary Anne Lee")).toEqual(["Mary Anne Lee"]);
    expect(named("@Sam can you look?", "Sam Rivera", "Sam")).toEqual(["Sam"]);
    expect(named("@Sam can you look?", "Sam Rivera", "Sam Lee")).toEqual([]);
    expect(named("@Sam Rivers can you look?", "Sam Rivera", "Sam Lee")).toEqual([]);
    // What follows the name isn't read into it.
    expect(named("@Sam Rivera-led work", "Sam Rivera", "Sam Lee")).toEqual(["Sam Rivera"]);
    // In brackets or bold, as the chat draws it.
    expect(named("(@Sam Rivera)", "Sam Rivera", "Sam Lee")).toEqual(["Sam Rivera"]);
    expect(named("**@Sam Rivera** can you check?", "Sam Rivera", "Sam Lee")).toEqual(["Sam Rivera"]);
    // A name in two scripts isn't its first word's.
    expect(named("@Sam 李 can you look?", "Sam", "Sam 李")).toEqual(["Sam 李"]);
    // What stands beside a name is still read.
    expect(named("@Sam Rivera @Bo look", "Sam Rivera", "Sam Lee", "Bo")).toEqual(["Sam Rivera", "Bo"]);
    // Code and quotes name no one.
    expect(named("`@Sam Rivera` is how", "Sam Rivera", "Sam Lee")).toEqual([]);
    expect(named("> @Sam Rivera look\n\nDone", "Sam Rivera", "Sam Lee")).toEqual([]);
    expect(named("```\n@Sam Rivera\n```", "Sam Rivera", "Sam Lee")).toEqual([]);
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
