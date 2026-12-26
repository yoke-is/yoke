import { describe, expect, it } from "vitest";
import { atCap, clockText, noteDraft, noteTitle, pcm16Base64, pieces, VOICE_NOTE_MAX_MS } from "./voiceNoteLogic";

describe("voice notes", () => {
  it("are capped at 30 minutes", () => {
    expect(VOICE_NOTE_MAX_MS).toBe(1_800_000);
    expect(atCap(0, 1_799_999)).toBe(false);
    expect(atCap(0, 1_800_000)).toBe(true);
    expect(atCap(1000, 1000 + 1_800_000)).toBe(true);
  });

  it("tell their length as a clock", () => {
    expect(clockText(0)).toBe("0:00");
    expect(clockText(65_400)).toBe("1:05");
    expect(clockText(1_800_000)).toBe("30:00");
    expect(clockText(3_725_000)).toBe("1:02:05");
    expect(noteTitle(65_400)).toBe("Voice note 1:05");
  });

  it("are cut at the quiet place nearest each piece's end, and nothing is lost or repeated", () => {
    const rate = 100;
    // 50 s of steady sound with a silent stretch from 18.5 s to 19.0 s.
    const s = new Float32Array(50 * rate).fill(0.5);
    s.fill(0, 1850, 1900);
    const cuts = pieces(s, rate);
    expect(cuts[0]).toEqual([0, 1875]);
    expect(cuts[0][1]).toBe(cuts[1][0]);
    expect(cuts.at(-1)![1]).toBe(5000);
    for (const [a, b] of cuts) expect(b - a).toBeLessThanOrEqual(20 * rate);
    expect(pieces(new Float32Array(10 * rate), rate)).toEqual([[0, 1000]]);
    expect(pieces(new Float32Array(0), rate)).toEqual([]);
  });

  it("go to the speech model as 16-bit PCM, low byte first", () => {
    const bytes = atob(pcm16Base64(new Float32Array([0, 0.5, -1, 2])));
    expect([...bytes].map((c) => c.charCodeAt(0))).toEqual([0, 0, 0x00, 0x40, 0x00, 0x80, 0xff, 0x7f]);
  });

  it("put their pill and transcript in the box, or the pill alone", () => {
    expect(noteDraft("lib-01ABC", "  I need support for my agents. ")).toBe("lib-01ABC I need support for my agents.");
    expect(noteDraft("lib-01ABC", null)).toBe("lib-01ABC ");
    expect(noteDraft("lib-01ABC", "   ")).toBe("lib-01ABC ");
  });
});
