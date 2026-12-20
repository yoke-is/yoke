import { describe, expect, it } from "vitest";
import corpus from "../../test-fixtures/stream-redaction.json";
import golden from "../../test-fixtures/redaction-golden.json";
import { type Level, type People, letter, parseIpv6, placeholder, redact, spans } from "../src/redact";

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
    expect(cases.length).toBe(995);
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

  it("changes nothing at none", () => {
    const text = "Mail dana@example.com with ghp_ABCDEFGHIJKLMNOPQRSTUVWX";
    expect(redact(text, "none", people)).toBe(text);
  });
});

describe("parseIpv6", () => {
  it("reads addresses as Rust's Ipv6Addr does", () => {
    expect(parseIpv6("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv6("fe80::1ff:fe23:4567:890a")).toEqual([0xfe80, 0, 0, 0, 0x1ff, 0xfe23, 0x4567, 0x890a]);
    expect(parseIpv6("::ffff:10.1.2.3")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x0a01, 0x0203]);
    expect(parseIpv6("1:2:3:4:5:6:7::")).toEqual([1, 2, 3, 4, 5, 6, 7, 0]);
    expect(parseIpv6("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("refuses what Rust's Ipv6Addr refuses", () => {
    for (const bad of ["1.2.3.4::", "1:2:3:4:5:6:7:8::", "12345::", "::ffff:01.2.3.4", ":::", "1::2::3", "", "::g"]) {
      expect(parseIpv6(bad), bad).toBeNull();
    }
  });
});
