import { describe, expect, it } from "vitest";
import corpus from "../../test-fixtures/stream-redaction.json";
import golden from "../../test-fixtures/redaction-golden.json";
import { type Level, type People, letter, placeholder, redact, spans } from "../src/redact";

// The same people the Mac's corpus test uses (src-tauri/src/redact.rs).
const people: People = {
  host: "Hollis Quent",
  names: ["Dana Example", "Rowan Fakename", "Maple Testperson", "Zoë Smith"],
  agents: ["maple", "otter"],
};

type Case = { name: string; input: string; hidden?: [string, string][]; floor?: boolean };

const levelOf = (c: Case): Level => (c.floor ? "floor" : "full");
const coarse = (s: string) => Math.min(48, Math.max(4, Math.ceil(Array.from(s).length / 4) * 4));

describe("the stream corpus", () => {
  it.each((corpus.positives as Case[]).map((c) => [c.name, c] as const))("hides %s", (_name, c) => {
    const found = spans(c.input, levelOf(c), people).map((s) => [letter(s.kind), c.input.slice(s.start, s.end)]);
    expect(found).toEqual(c.hidden);
    const out = redact(c.input, levelOf(c), people);
    for (const [kind, hidden] of c.hidden!) {
      expect(out).toContain(`\uE000${kind}${coarse(hidden)}\uE001`);
      expect(out).not.toContain(hidden);
    }
    // An invisible character between every pair changes nothing found.
    const spread = Array.from(c.input, (ch) => ch + "\u200B").join("");
    const kinds = (text: string) => spans(text, levelOf(c), people).map((s) => s.kind);
    expect(kinds(spread)).toEqual(kinds(c.input));
    // What the floor hides, everything hides.
    const full = redact(c.input, "full", people);
    for (const [, hidden] of c.hidden!) expect(full).not.toContain(hidden);
  });

  it.each((corpus.negatives as Case[]).map((c) => [c.name, c] as const))("leaves %s byte for byte", (_name, c) => {
    expect(redact(c.input, "full", people)).toBe(c.input);
  });

  it.each((corpus.floor_negatives as Case[]).map((c) => [c.name, c] as const))("leaves %s at the floor", (_name, c) => {
    expect(redact(c.input, "floor", people)).toBe(c.input);
  });
});

describe("the Mac's golden outputs", () => {
  const cases = golden.cases as { level: Level; input: string; output: string }[];

  it("has the samples the Rust test writes", () => {
    expect(golden.people).toEqual(people);
    expect(cases.length).toBe(1002);
  });

  it("matches every output", () => {
    const wrong = cases.filter((c) => redact(c.input, c.level, golden.people as People) !== c.output);
    expect(wrong.map((c) => ({ level: c.level, input: c.input, want: c.output, got: redact(c.input, c.level, golden.people as People) }))).toEqual([]);
  });
});

describe("redact", () => {
  it("coarsens a placeholder's length to a multiple of 4 between 4 and 48", () => {
    expect(placeholder("email", 0)).toBe("\uE000e4\uE001");
    expect(placeholder("email", 4)).toBe("\uE000e4\uE001");
    expect(placeholder("email", 6)).toBe("\uE000e8\uE001");
    expect(placeholder("email", 12)).toBe("\uE000e12\uE001");
    expect(placeholder("email", 13)).toBe("\uE000e16\uE001");
    expect(placeholder("secret", 5000)).toBe("\uE000s48\uE001");
  });

  it("counts characters, not UTF-16 units, for a placeholder's length", () => {
    // Five astral letters are ten UTF-16 units: the blur is 8 wide, not 12.
    const name = "𝐃𝐚𝐧𝐚𝐱";
    expect(redact(`ask ${name} now`, "full", { names: [name], agents: [] })).toBe("ask \uE000n8\uE001 now");
  });

  it("hides a key split by a zero-width space whole, with the invisible character", () => {
    expect(redact("token ghp_ABCDEF\u200BGHIJKLMNOPQRSTUVWX done", "floor", { names: [], agents: [] })).toBe("token \uE000s32\uE001 done");
  });

  it("hides a key split by a control character at every level", () => {
    for (const level of ["floor", "full"] as const) {
      expect(redact("token ghp_ABCDEF\u0001GHIJKLMNOPQRSTUVWX done", level, { names: [], agents: [] }), level).toBe("token \uE000s32\uE001 done");
      expect(redact("so\u0001ghp_ABCDEF\u0001GHIJKLMNOPQRSTUVWX done", level, { names: [], agents: [] }), level).toBe("so\u0001\uE000s32\uE001 done");
    }
  });

  it("hides a PEM block cut before its END line to the end of the field", () => {
    const text = "key: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nmore";
    expect(redact(text, "floor", { names: [], agents: [] })).toBe("key: \uE000s48\uE001");
  });

  it("hides a key, a Yoke invite link and a Chief share link at the floor, but no email or public URL", () => {
    const text =
      "Mail dana@example.com, see https://example.com/page, key ghp_ABCDEFGHIJKLMNOPQRSTUVWX, " +
      "join https://yoke.is/join/r1#k=abc&i=x, chat https://chief.bot/shared/chat/abc123, local http://localhost:3000/admin";
    const out = redact(text, "floor", { names: [], agents: [] });
    expect(out).toBe(
      "Mail dana@example.com, see https://example.com/page, key \uE000s28\uE001, " +
        "join \uE000k36\uE001, chat \uE000k36\uE001, local \uE000u28\uE001",
    );
  });

  it("drops placeholder delimiters from source text so a placeholder can't be forged", () => {
    const forged = "see \uE000e12\uE001 here";
    expect(redact(forged, "full", { names: [], agents: [] })).toBe("see e12 here");
    expect(redact(forged, "none", { names: [], agents: [] })).toBe(forged);
  });

  it("keeps the host's and agents' names at full", () => {
    expect(redact("Hollis Quent asked @maple and otter to help Dana", "full", people)).toBe(
      "Hollis Quent asked @maple and otter to help \uE000n4\uE001",
    );
  });

  it("gives spans in UTF-16 offsets, as JavaScript indexes a string", () => {
    expect(spans("\u{1F600} dana@example.com", "full", people)).toEqual([{ start: 3, end: 19, kind: "email" }]);
  });

  it("changes nothing at none", () => {
    const text = "Mail dana@example.com with ghp_ABCDEFGHIJKLMNOPQRSTUVWX";
    expect(redact(text, "none", people)).toBe(text);
  });
});

describe("hostile text", () => {
  // A backtracking regex engine takes seconds to minutes on each of these at this size, retrying
  // every start ("key" repeated, 16 KB: 575 s). Rust's engine is linear: milliseconds.
  const shapes: [string, string][] = [
    ["key", "key"],
    ["token_", "token_"],
    ["letters", "a"],
    ["a.", "a."],
    ["a-", "a-"],
    ["a+", "a+"],
    ["digits", "1"],
    ["1-", "1-"],
    ["1.", "1."],
    ["A_", "A_"],
    ["1.2.", "1.2."],
    ["sk-", "sk-"],
    ["eyJ.", "eyJ."],
    ["ghp_", "ghp_"],
    ["AKIA", "AKIA"],
    ["0x", "0x"],
  ];

  it.each(shapes)("redacts 64 KB of %s in linear time", (_name, unit) => {
    const text = unit.repeat(Math.ceil(65_536 / unit.length));
    const started = performance.now();
    redact(text, "full", people);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("redacts 64 KB of upper-case letters ending in = in linear time", () => {
    const started = performance.now();
    redact("A".repeat(65_536) + "=", "full", people);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("people", () => {
  it("hides names from a list of 8,000 people without throwing", () => {
    const names = Array.from({ length: 8_000 }, (_, i) => `Person${i} Surname${i}`);
    expect(redact("ask Person42 Surname42 and Person7999 Surname7999 today", "full", { host: null, names, agents: [] })).toBe(
      "ask \uE000n20\uE001 and \uE000n24\uE001 today",
    );
  });

  it("redacts a thousand texts for 100 people about as fast as for nobody, building their names once", () => {
    const filler = "The build on the staging branch passed after the retry; ".repeat(15);
    const texts = Array.from({ length: 1_000 }, (_, i) => `${filler}Member${i % 100} Surname${i % 100} will check it.`);
    const hundred: People = { host: "Hollis Quent", names: Array.from({ length: 100 }, (_, i) => `Member${i} Surname${i}`), agents: ["maple"] };
    const time = (who: People) => {
      const started = performance.now();
      for (const text of texts) redact(text, "full", who);
      return performance.now() - started;
    };
    time({ host: null, names: [], agents: [] });
    const nobody = time({ host: null, names: [], agents: [] });
    const named = time(hundred);
    // Rebuilding the names' pattern for each text took about 50 times as long as the texts alone;
    // the margin is for a busy runner, and the Rust tests check how often the names are built.
    expect(named).toBeLessThan(5 * nobody + 1_000);
    expect(redact(texts[42], "full", hundred)).toBe(`${filler}\uE000n20\uE001 will check it.`);
  });

  it("reads a null host as no host", () => {
    expect(redact("ask Dana Example", "full", { host: null, names: ["Dana Example"], agents: [] })).toBe("ask \uE000n12\uE001");
  });

  it("reads a lone surrogate as U+FFFD, keeping offsets into the original text", () => {
    expect(redact("a\uD800b dana@example.com \uDC00", "full", people)).toBe("a\uFFFDb \uE000e16\uE001 \uFFFD");
    expect(spans("a\uD800b dana@example.com", "full", people)).toEqual([{ start: 4, end: 20, kind: "email" }]);
    expect(redact("ask Dana\uD800", "full", { host: null, names: ["Dana\uD800"], agents: [] })).toBe("ask \uE000n8\uE001");
  });

  it("throws on a level it doesn't know, and works again after", () => {
    expect(() => redact("x", "most" as Level, people)).toThrow(/unknown level/);
    expect(redact("Mail dana@example.com", "full", people)).toBe("Mail \uE000e16\uE001");
  });
});
