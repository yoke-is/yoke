// @vitest-environment happy-dom
// The palette's Settings results against the sections the real Settings draws, for each kind of person.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn());
const platform = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./platform", async (real) => ({ ...(await real<object>()), get browserGuest() { return platform.browserGuest; } }));
import { call, state } from "./app";
import { closeCommandPalette, openCommandPalette } from "./commandPalette";
import { closeSettings, settingsView } from "./settings";

const SOMETIMES = ["Concierge", "Keep improving", "Push to talk", "Read aloud", "Try a bot", "Your voice"];
let has: { ai: boolean; voice: boolean; bots: boolean };
beforeEach(() => {
  has = { ai: true, voice: true, bots: true };
  Object.assign(state, { role: "host", selected: "own", joined: [{ room: "theirs", access: "viewer" }], projects: ["own", "theirs"].map((id) => ({ id, name: id, folder: "", kitchen: { host: "local", name: id } })) });
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd.startsWith("voice_") && !has.voice) throw { kind: "unknown", message: "no voice" };
    if (cmd === "get_settings") return { bots: { aliases: has.bots ? { grok: "x" } : {} }, tools: {}, guidelines: "", instructions: "" };
    if (cmd === "ai_status") return { enabled: has.ai, active: has.ai, balance_units: 1, units_per_credit: 1, problem: null };
    if (cmd === "tts_natural_preference") return false;
    return ["accounts_list", "tts_voices", "beads_list"].includes(cmd) ? [] : null;
  });
});
afterEach(() => { closeCommandPalette(false); closeSettings(); platform.browserGuest = false; document.body.replaceChildren(); });

const settled = () => new Promise((r) => setTimeout(r, 50));
async function offered() {
  openCommandPalette(); await settled();
  return [...document.querySelectorAll('.command-results [aria-label="Settings"] .command-option-label')].map((e) => e.textContent!).sort();
}
async function drawn() {
  const el = settingsView(call); document.body.append(el); await settled();
  const sections = [...el.querySelectorAll<HTMLElement>(".settings-content > section")];
  return { shown: sections.filter((s) => !s.hidden).map((s) => s.querySelector("h2")!.textContent!).sort(), hidden: sections.filter((s) => s.hidden).length };
}

it("offers every section Settings has", async () => {
  const { shown, hidden } = await drawn();
  expect(hidden).toBe(0);
  expect(shown).toEqual(expect.arrayContaining(["Appearance", "Macs", ...SOMETIMES]));
  expect(await offered()).toEqual(shown);
});
it.each([
  ["AI is off", () => { has.ai = false; }, ["Read aloud"]],
  ["the build has no voice", () => { has.voice = false; }, ["Push to talk", "Your voice"]],
  ["no bot is set up", () => { has.bots = false; }, ["Try a bot"]],
  ["someone else's project is open", () => { state.selected = "theirs"; }, ["Concierge", "Keep improving"]],
] as const)("offers only what Settings shows when %s", async (_when, change, gone) => {
  change();
  const { shown } = await drawn();
  expect(SOMETIMES.filter((s) => !shown.includes(s))).toEqual(gone);
  expect(await offered()).toEqual(shown);
});
it.each([["collaborator", false], ["viewer", false], ["collaborator", true], ["viewer", true]] as const)("offers an invited %s no section, as they have no Settings (web app: %s)", async (access, web) => {
  Object.assign(state, { role: "guest", selected: "theirs", joined: [{ room: "theirs", access }] });
  platform.browserGuest = web;
  expect(await offered()).toEqual([]);
  expect(document.querySelector(".command-option")).not.toBeNull();
});
