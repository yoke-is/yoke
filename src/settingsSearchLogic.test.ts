import { describe, expect, it } from "vitest";
import { matchSettings, type SettingEntry } from "./settingsSearchLogic";

const entries: SettingEntry[] = [
  { section: "Autonomy", label: "Autonomy", description: "", isSection: true },
  { section: "Autonomy", label: "Ask before merging at", description: "Risk thresholds still apply to automatic deploys." },
  { section: "Autonomy", label: "Automatic deploys", description: "" },
  { section: "Read aloud", label: "Read aloud", description: "", isSection: true },
  { section: "Read aloud", label: "Use Google natural voice", description: "Sends the text being read to Google." },
  { section: "Accounts", label: "Accounts", description: "", isSection: true },
];

const labels = (q: string) => matchSettings(entries, q).map((e) => e.label);

describe("matchSettings", () => {
  it("finds nothing for an empty or blank query", () => {
    expect(labels("")).toEqual([]);
    expect(labels("   ")).toEqual([]);
  });

  it("matches labels and descriptions, ignoring case, across sections", () => {
    expect(labels("GOOGLE")).toEqual(["Use Google natural voice"]);
    expect(labels("thresholds")).toEqual(["Ask before merging at"]);
  });

  it("needs every word, in any order", () => {
    expect(labels("deploys automatic")).toEqual(["Ask before merging at", "Automatic deploys"]);
    expect(labels("automatic voice")).toEqual([]);
  });

  it("lists a matching section before the settings inside it", () => {
    expect(labels("auto")).toEqual(["Autonomy", "Ask before merging at", "Automatic deploys"]);
  });

  it("finds a setting by its section's name too", () => {
    expect(labels("read aloud google")).toEqual(["Use Google natural voice"]);
  });
});
