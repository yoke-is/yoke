import { describe, expect, it } from "vitest";
import { agentKey, defaultVoiceLabel, groupVoices, pickableVoices, readAloudOffered, resolveSpeed, resolveVoice, rowVoiceLine, speedLabel, SPEEDS, type MacVoice, type VoiceChoices } from "./voiceLogic";

const v = (id: string, name: string, language: string): MacVoice => ({ id, name, language, quality: "default", gender: "unspecified" });
const daniel = v("com.apple.voice.compact.en-GB.Daniel", "Daniel", "en-GB");
const samantha = v("com.apple.voice.compact.en-US.Samantha", "Samantha", "en-US");
const evan = v("com.apple.voice.enhanced.en-US.Evan", "Evan", "en-US");
const thomas = v("com.apple.voice.compact.fr-FR.Thomas", "Thomas", "fr-FR");
const siri = v("com.apple.siri.natural.en-US.Aaron", "Aaron", "en-US");
const all = [daniel, samantha, evan, thomas];
const none: VoiceChoices = { voices: {}, speed: { agents: {} } };
const key = agentKey("p1", "ada");

function choices(c: { agent?: string; def?: string; speed?: number; defSpeed?: number }): VoiceChoices {
  return {
    voices: { system: { default: c.def, agents: c.agent ? { [key]: c.agent } : {} } },
    speed: { default: c.defSpeed, agents: c.speed ? { [key]: c.speed } : {} },
  };
}

describe("voiceLogic", () => {
  it("keys agents by project and name", () => {
    expect(agentKey("p1", "ada")).toBe("p1/ada");
  });

  it("hides Siri's natural voices", () => {
    expect(pickableVoices([daniel, siri, samantha])).toEqual([daniel, samantha]);
  });

  it("groups voices by accent, keeping their order inside a group", () => {
    const groups = groupVoices([samantha, evan, thomas, daniel, siri]);
    expect(groups.map((g) => g.label)).toEqual(["American English", "British English", "French (France)"]);
    expect(groups[0].voices).toEqual([samantha, evan]);
  });

  it("resolves the agent's voice, then the default, then the system voice", () => {
    expect(resolveVoice(none, key, all)).toBeNull();
    expect(resolveVoice(choices({ def: samantha.id }), key, all)).toEqual(samantha);
    expect(resolveVoice(choices({ def: samantha.id, agent: daniel.id }), key, all)).toEqual(daniel);
    expect(resolveVoice(choices({ def: samantha.id, agent: daniel.id }), "p1/bob", all)).toEqual(samantha);
  });

  it("skips a voice no longer on this Mac", () => {
    expect(resolveVoice(choices({ def: samantha.id, agent: "gone" }), key, all)).toEqual(samantha);
    expect(resolveVoice(choices({ def: "gone", agent: "gone too" }), key, all)).toBeNull();
  });

  it("resolves speed from the agent, then the default, then 1x", () => {
    expect(resolveSpeed(none, key)).toBe(1);
    expect(resolveSpeed(choices({ defSpeed: 1.5 }), key)).toBe(1.5);
    expect(resolveSpeed(choices({ defSpeed: 1.5, speed: 0.75 }), key)).toBe(0.75);
  });

  it("holds a hand-edited speed to 0.75x–2x", () => {
    expect(resolveSpeed(choices({ speed: 99 }), key)).toBe(2);
    expect(resolveSpeed(choices({ defSpeed: 0.1 }), key)).toBe(0.75);
  });

  it("offers the speeds the menu shows", () => {
    expect(SPEEDS.map(speedLabel)).toEqual(["0.75x", "1x", "1.25x", "1.5x", "1.75x", "2x"]);
  });

  it("names the default voice in the Default entry", () => {
    expect(defaultVoiceLabel(none, all)).toBe("Default (Mac voice)");
    expect(defaultVoiceLabel(choices({ def: samantha.id }), all)).toBe("Default (Samantha)");
    expect(defaultVoiceLabel(choices({ def: "gone" }), all)).toBe("Default (Mac voice)");
  });

  it("shows the row's voice line only for the agent's own choices", () => {
    expect(rowVoiceLine(choices({ def: samantha.id, defSpeed: 1.5 }), key, all)).toBeNull();
    expect(rowVoiceLine(choices({ agent: daniel.id }), key, all)).toBe("Voice: Daniel");
    expect(rowVoiceLine(choices({ speed: 1.25 }), key, all)).toBe("Voice: 1.25x");
    expect(rowVoiceLine(choices({ agent: daniel.id, speed: 1.25 }), key, all)).toBe("Voice: Daniel · 1.25x");
    expect(rowVoiceLine(choices({ agent: "gone", speed: 1.25 }), key, all)).toBe("Voice: 1.25x");
  });

  it("offers read-aloud unless AI Enabled is known to be off", () => {
    expect(readAloudOffered(null)).toBe(true);
    expect(readAloudOffered({ enabled: true, active: false, balance_units: 0, units_per_credit: 1, problem: null })).toBe(true);
    expect(readAloudOffered({ enabled: false, active: false, balance_units: 0, units_per_credit: 1, problem: null })).toBe(false);
  });
});
