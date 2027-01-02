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
import { answeredOn } from "./components/projectLinks";
import { closeSettings, settingsView } from "./settings";
import { resetUsage, startUsage } from "./usage";

const SOMETIMES = ["Accounts on your other Macs", "Anonymous usage", "Concierge", "Keep improving", "Push to talk", "Read aloud", "Sharing", "Try a bot", "Your voice"];
let has: { ai: boolean; voice: boolean; bots: boolean; links: boolean; readable: boolean };
beforeEach(async () => {
  has = { ai: true, voice: true, bots: true, links: true, readable: true };
  Object.assign(state, { role: "host", selected: "own", joined: [{ room: "theirs", access: "viewer" }], projects: ["own", "theirs", "away"].map((id) => ({ id, name: id, folder: "", kitchen: { host: id === "own" ? "local" : "mini", name: id } })) });
  invoke.mockClear();
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd.startsWith("voice_") && !has.voice) throw { kind: "unknown", message: "no voice" };
    if (cmd === "get_settings") return { bots: { aliases: has.bots ? { grok: "x" } : {} }, tools: {}, guidelines: "", instructions: "" };
    if (cmd === "ai_status") return { enabled: has.ai, active: has.ai, balance_units: 1, units_per_credit: 1, problem: null };
    if (cmd === "tts_natural_preference") return false;
    if (cmd === "project_links" && !has.readable) throw { kind: "unknown", message: "Yoke couldn't read this project's sharing settings, so nothing is shared." };
    if (cmd === "project_links") return { on: has.links, share_data: "admins", may_set: true, links: [], sources: [] };
    if (cmd === "usage_view") return { available: true, on: false, ask: false, sent: false };
    if (cmd === "remote_logins") return state.projects.some((p) => p.id === "away") ? [{ host: "mini", logins: 1, added: [] }] : [];
    return ["accounts_list", "tts_voices", "beads_list"].includes(cmd) ? [] : null;
  });
  await startUsage();
});
afterEach(() => { answeredOn.clear(); closeCommandPalette(false); closeSettings(); resetUsage(); platform.browserGuest = false; document.body.replaceChildren(); });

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
  ["links between projects are off", () => { has.links = false; }, ["Sharing"]],
  ["the project's sharing settings can't be read", () => { has.readable = false; }, []],
  ["no project of theirs runs on another Mac", () => { state.projects = state.projects.filter((p) => p.id !== "away"); }, ["Accounts on your other Macs"]],
  ["the build never shares usage", () => { resetUsage(); }, ["Anonymous usage"]],
  ["someone else's project is open", () => { state.selected = "theirs"; }, ["Concierge", "Keep improving", "Sharing"]],
] as const)("offers only what Settings shows when %s", async (_when, change, gone) => {
  change();
  const { shown } = await drawn();
  expect(SOMETIMES.filter((s) => !shown.includes(s))).toEqual(gone);
  expect(await offered()).toEqual(shown);
});
it("offers an Admin of someone else's project its Sharing section once the Owner's Yoke has answered, without asking it", async () => {
  Object.assign(state, { selected: "theirs", joined: [{ room: "theirs", access: "owner", admitted: true, connected: true, host_online: true }] });
  // Settings may already say that it is asking; the palette offers only what is known to be there.
  expect(await offered()).not.toContain("Sharing");
  closeCommandPalette(false);
  answeredOn.add("theirs");
  expect(await offered()).toContain("Sharing");
  expect(invoke.mock.calls.map(([cmd]) => cmd)).not.toContain("project_links");
  const { shown } = await drawn();
  expect(shown).toContain("Sharing");
});
it.each([["collaborator", false], ["viewer", false], ["collaborator", true], ["viewer", true]] as const)("offers an invited %s no section, as they have no Settings (web app: %s)", async (access, web) => {
  Object.assign(state, { role: "guest", selected: "theirs", joined: [{ room: "theirs", access }] });
  platform.browserGuest = web;
  expect(await offered()).toEqual([]);
  expect(document.querySelector(".command-option")).not.toBeNull();
});
