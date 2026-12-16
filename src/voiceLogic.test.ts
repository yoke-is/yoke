import { describe, expect, it } from "vitest";
import { groupVoices, pickableVoices, readAloudOffered, resolveSpeed, resolveVoice, speedLabel, SPEEDS, type MacVoice, type VoiceChoices } from "./voiceLogic";

const v = (id: string, name: string, language: string): MacVoice => ({ id, name, language, quality: "default", gender: "unspecified" });
const daniel = v("com.apple.voice.compact.en-GB.Daniel", "Daniel", "en-GB");
const samantha = v("com.apple.voice.compact.en-US.Samantha", "Samantha", "en-US");
const evan = v("com.apple.voice.enhanced.en-US.Evan", "Evan", "en-US");
const thomas = v("com.apple.voice.compact.fr-FR.Thomas", "Thomas", "fr-FR");
const siri = v("com.apple.siri.natural.en-US.Aaron", "Aaron", "en-US");
const all = [daniel, samantha, evan, thomas];
const none: VoiceChoices = { voices: {}, speed: { agents: {} } };
const key = "p1/ada";

function choices(c: { agent?: string; def?: string; speed?: number; defSpeed?: number }): VoiceChoices {
  return {
    voices: { system: { default: c.def, agents: c.agent ? { [key]: c.agent } : {} } },
    speed: { default: c.defSpeed, agents: c.speed ? { [key]: c.speed } : {} },
  };
}

describe("voiceLogic", () => {
  it("hides Siri's natural voices", () => {
    expect(pickableVoices([daniel, siri, samantha])).toEqual([daniel, samantha]);
  });

  it("groups voices by accent, keeping their order inside a group", () => {
    const groups = groupVoices([samantha, evan, thomas, daniel, siri]);
    expect(groups.map((g) => g.label)).toEqual(["American English", "British English", "French (France)"]);
    expect(groups[0].voices).toEqual([samantha, evan]);
  });

  it("uses the default voice, else the system voice, and ignores an old per-agent voice", () => {
    expect(resolveVoice(none, all)).toBeNull();
    expect(resolveVoice(choices({ def: samantha.id }), all)).toEqual(samantha);
    expect(resolveVoice(choices({ def: samantha.id, agent: daniel.id }), all)).toEqual(samantha);
    expect(resolveVoice(choices({ agent: daniel.id }), all)).toBeNull();
  });

  it("skips a voice no longer on this Mac", () => {
    expect(resolveVoice(choices({ def: "gone", agent: samantha.id }), all)).toBeNull();
  });

  it("uses the default speed, else 1x, and ignores an old per-agent speed", () => {
    expect(resolveSpeed(none)).toBe(1);
    expect(resolveSpeed(choices({ defSpeed: 1.5 }))).toBe(1.5);
    expect(resolveSpeed(choices({ defSpeed: 1.5, speed: 0.75 }))).toBe(1.5);
    expect(resolveSpeed(choices({ speed: 0.75 }))).toBe(1);
  });

  it("holds a hand-edited speed to 0.75x–2x", () => {
    expect(resolveSpeed(choices({ defSpeed: 99 }))).toBe(2);
    expect(resolveSpeed(choices({ defSpeed: 0.1 }))).toBe(0.75);
  });

  it("offers the speeds the menu shows", () => {
    expect(SPEEDS.map(speedLabel)).toEqual(["0.75x", "1x", "1.25x", "1.5x", "1.75x", "2x"]);
  });

  it("offers read-aloud unless AI Enabled is known to be off", () => {
    expect(readAloudOffered(null)).toBe(true);
    expect(readAloudOffered({ enabled: true, active: false, balance_units: 0, units_per_credit: 1, problem: null })).toBe(true);
    expect(readAloudOffered({ enabled: false, active: false, balance_units: 0, units_per_credit: 1, problem: null })).toBe(false);
  });
});
