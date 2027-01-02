// Settings: Plow home, trying a bot, and this Mac's tool paths. Bots are added from the Agents panel's Add agents.
import { sendKeySection } from "./sendKey";
import { settingsHelp, settingsDetails, bindSettingsDetails } from "./settingsDetails";
import { MOVED_SECTIONS } from "./settingsLink";
import { settingsSearch } from "./settingsSearch";
import { usageSection } from "./usage";
import { scrollToShow } from "./settingsNavLogic";
import { keepSettingsDraft, keptBox, keptEntry, settingsDraft, unsavedNote } from "./settingsDrafts";
import { fleetSection } from "./fleet";
import { autoscaleSection } from "./autoscale";
import { buildCleanupSection } from "./buildCleanup";
import { aiSettings } from "./aiSettings";
import { readAloudSection } from "./readAloudSettings";
import { themeChoices } from "./theme";
import "./settings.css";
import { AUTONOMY_LEVELS, autonomyState, autonomyOverrides, instructionsToSave, shownInstructions, slideTo, type InstructionDrafts, type LevelInstructions, type RiskCode, type RiskSettings } from "./autonomyLogic";
import { eventLine, runBotExchange, type BotEvent, type BotSettings } from "./bots";
import { isRemote, plainSentence, plainWords } from "./logic";
import { agents, autoRetire } from "./agents";
import { agentName } from "./agentLogic";
import { assumedOwners } from "./assumedOwners";
import { DEFAULT_DELAY_MS, STANDBY_MS, optIn, saveAutoRetire, setDelay, shortTime } from "./autoRetire";
import { openReport } from "./components/reportProblem";
import { accountsSection, type AccountView } from "./accounts";
import { agentLimits, agentLimitsList, codexElsewhere } from "./agentLimits";
import { state } from "./app";
import { macsSection } from "./components/macsSection";
import { yourMacsSection } from "./components/yourMacsSection";
import { signedInPerson } from "./signin";
import { reloadAgentSessions } from "./components/shippingStats";
import { knightwatchSection } from "./knightwatchSettings";
import { macLogins } from "./components/macLogins";
import { phoneSection } from "./phone";
import { roomListSection } from "./roomList";
import { onePasswordSection } from "./onePassword";
import { blogSettingsSection } from "./blogSettings";
import { ownProjects } from "./role";
import { requestLimits } from "./requestCap";
import { voiceprintSection } from "./voiceprint";
import { talkKeySection } from "./talkKeySettings";
import { instructionUpdatesSection } from "./instructionUpdates";
import { stop } from "./stop";
import { momentNoise } from "./momentNoise";
import { dragCaptureOn, setDragCapture } from "./drag/capturePreference";
import { otherMemory } from "./otherMemory";
import { orphanPreviews } from "./orphanPreviews";
import { stopNote } from "./stopLogic";
import { withHelpAsk } from "./components/helpAsk";
import { oneKeyChoice } from "./oneKey";
import { keepImprovingSection } from "./components/keepImproving";
import { conciergeModelSection } from "./components/conciergeModel";
import { sharingDrawn, sharingSection } from "./sharingSettings";

export type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

interface ToolPaths {
  kitchen?: string;
  bd?: string;
  plow?: string;
  ssh?: string;
}

interface Replacement {
  heard: string;
  write: string;
}

/** The switch thresholds the backend accepts (`SWITCH_AT_CHOICES`); 0 is off. */
const SWITCH_CHOICES = [0, 70, 80, 85, 90, 95];

interface SettingsData {
  bots: BotSettings;
  tools: ToolPaths;
  auto_update: boolean;
  /** The percent of an account's limit at which running agents move to another; 0 is off. */
  switch_at: number;
  /** Whether the watcher moves agents paused on a limit to another of the person's accounts. */
  move_paused?: boolean;
  backlog_sweep: boolean;
  /** Whether one of each project's agents audits the Concierge's answers to the host every hour. */
  lead_audit?: boolean;
  /** Whether the Shipped chart counts this Mac's Claude Code and Codex sessions, the host's own and their agents'. */
  agent_sessions?: boolean;
  commit_sessions?: boolean;
  commit_sessions_others?: boolean;
  commit_sessions_old_kitchen?: boolean;
  /** Whether this Mac's Claude Code and Codex token use goes to the Builder Index; off unless turned on. */
  builder_index?: boolean;
  /** The Builder Index username; the API key itself never comes to the page. */
  builder_index_username?: string | null;
  /** Whether a Builder Index API key is saved in the Keychain. */
  builder_index_has_key?: boolean;
  /** While the switch is on, what still keeps reporting from starting. */
  builder_index_waiting?: string | null;
  guidelines: string;
  risk_levels_error?: string | null;
  risk_levels?: RiskSettings;
  /** Each autonomy level's agent instructions. */
  autonomy_instructions?: LevelInstructions[];
  autonomy_instructions_error?: string | null;
  replacements?: Replacement[];
  /** Where an unreadable replacements file was moved aside to. */
  replacements_moved?: string | null;
  /** What new agents start with. */
  instructions: string;
  sparkle?: { projects: string[]; agent_projects?: string[]; transcript_projects?: string[]; has_key: boolean };
}

/** The replacement rows left unsaved, if any. */
function keptReplacements(): Replacement[] | null {
  try {
    const rows: unknown = JSON.parse(settingsDraft("replacements") ?? "null");
    return Array.isArray(rows) && rows.every((r) => typeof r?.heard === "string" && typeof r?.write === "string") ? rows.map(({ heard, write }) => ({ heard, write })) : null;
  } catch {
    return null;
  }
}

const TOOLS = ["kitchen", "bd", "plow", "ssh"] as const;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string | null | false | undefined)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

function btn(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = h("button", { type: "button", class: cls }, label);
  b.addEventListener("click", onClick);
  return b;
}

/** The yoke.is docs section on who answers for agent work and what YOLO means. */
const AUTONOMY_DOCS_URL = "https://yoke.is/docs/agents#accountability";


let view: HTMLElement | null = null;
let removeScrollListener: (() => void) | null = null;
let disposeAi: (() => void) | null = null;
let cancelTry: (() => void) | null = null;
let stopMacs: (() => void) | null = null;
/** Draws Your phone again, for whoever is signed in now. */
let redrawPhone: (() => void) | null = null;
/** Draws Paired Macs again, for whoever is signed in now. */
let redrawYourMacs: (() => void) | null = null;
let stopRoomList: (() => void) | null = null;

/** Saves not yet read back, one begun in a Settings left since included. */
let saves = 0;
const saving = () => saves > 0;
/** Reads the open Settings again. */
let reload: (() => void) | null = null;

let requestedSection: string | null = null;
let revealSection: (() => void) | null = null;
let focusSearch: (() => boolean) | null = null;

/** ⌘F while Settings is open: put the keyboard in its search box. */
export function focusSettingsSearch(): boolean {
  return focusSearch?.() ?? false;
}

/** Select a Settings section, or one part of a section by its heading, including one whose
 *  integration is still loading. */
export function focusSettingsSection(label: string) {
  requestedSection = label;
  revealSection?.();
}

/** The Settings screen; built once while open so typing survives re-renders. */
export function settingsView(call: Call, onSwitchAtSaved?: (percent: number) => void, onAccountsRead?: (accounts: AccountView[], sequence: number) => void, onMovePausedSaved?: (on: boolean) => void): HTMLElement {
  if (view) return view;
  const el = h("section", { class: "settings", "aria-label": "Settings" });
  view = el;
  bindSettingsDetails(el);
  const nav = h("nav", { class: "settings-nav", "aria-label": "Settings sections" });
  const content = h("div", { class: "settings-content" });
  // Empty: the first section shown is current.
  let currentSection = "";
  let settingsLoaded = false;
  let sections: HTMLElement[] = [];
  const updateNav = () => {
    const next = [...content.children].filter((part): part is HTMLElement => part instanceof HTMLElement && part.tagName === "SECTION" && !part.hidden && !!part.querySelector("h2"));
    // Integrations draw their sections later, so each heading gets its ? the first time it shows.
    for (const section of next) {
      const heading = section.querySelector("h2")!;
      if (!heading.querySelector(":scope > .help-ask")) withHelpAsk(section, heading, `the ${heading.textContent} settings`);
    }
    if (next.length === sections.length && next.every((section, index) => section === sections[index])) return;
    sections = next;
    if (!sections.some((section) => section.querySelector("h2")!.textContent === currentSection)) currentSection = sections[0]?.querySelector("h2")!.textContent ?? "";
    nav.replaceChildren(...sections.map((section) => {
      const label = section.querySelector("h2")!.textContent!;
      section.id = `settings-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      const button = btn(label, () => {
        section.scrollIntoView({ block: "start" });
        held = section;
        highlight(label);
      });
      button.setAttribute("aria-controls", section.id);
      return button;
    }));
    highlight(currentSection);
    revealSection?.();
  };
  const highlight = (label: string) => {
    currentSection = label;
    for (const button of nav.querySelectorAll("button")) {
      if (button.textContent === label) button.setAttribute("aria-current", "location");
      else button.removeAttribute("aria-current");
    }
    // A window too short for every section scrolls the list: keep the current one in it.
    const current = nav.querySelector<HTMLElement>('[aria-current="location"]');
    if (!current || nav.scrollHeight <= nav.clientHeight) return;
    const row = current.getBoundingClientRect();
    const offset = row.top - nav.getBoundingClientRect().top + nav.scrollTop;
    const to = scrollToShow(offset, offset + row.height, nav.scrollTop, nav.clientHeight);
    if (to !== null) nav.scrollTop = to;
  };
  const search = settingsSearch(nav, () => sections, (name, whole) => {
    highlight(name);
    if (whole) held = sectionNamed(name);
  });
  focusSearch = search.focus;
  el.append(h("div", { class: "settings-layout" }, search.element, content));
  // The sections above the one just opened can still be loading, and WebKit doesn't make up for what they
  // add: it would push the opened one off the screen. It is held in place until the person does something.
  let held: HTMLElement | null = null;
  const sectionNamed = (name?: string | null) => sections.find((section) => section.querySelector("h2")!.textContent === name) ?? null;
  const letGo = () => { held = null; };
  // A press from VoiceOver or a script can be a click with no pointer event before it.
  const LETS_GO = ["wheel", "touchstart", "pointerdown", "click", "keydown"] as const;
  for (const type of LETS_GO) document.addEventListener(type, letGo, { capture: true, passive: true });
  const grown = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
    // A redraw replaces most sections: go on with the new one of the same name.
    if (held && !held.isConnected) held = sectionNamed(held.querySelector("h2")?.textContent);
    held?.scrollIntoView({ block: "start" });
  });
  grown?.observe(content);
  revealSection = () => {
    if (!settingsLoaded) return;
    const label = requestedSection;
    if (label === null) return;
    const named = (el: HTMLElement, heading: string) => el.querySelector(heading)?.textContent;
    const heading = MOVED_SECTIONS[label] ?? label;
    const target = sections.find((section) => named(section, "h2") === heading)
      ?? sections.flatMap((section) => [...section.querySelectorAll<HTMLElement>(":scope > section")]).find((part) => named(part, ":scope > h3") === heading);
    if (!target) return;
    const section = named(sections.find((s) => s.contains(target))!, "h2")!;
    queueMicrotask(() => {
      if (!target.isConnected || requestedSection !== label) return;
      requestedSection = null;
      target.scrollIntoView({ block: "start" });
      highlight(section);
      const focus = target.querySelector<HTMLElement>("input:not([disabled]), textarea:not([disabled]), button:not([disabled], .help-ask), select:not([disabled])") ?? target;
      if (focus === target) target.setAttribute("tabindex", "-1");
      for (let parent = focus.parentElement; parent && parent !== target; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      }
      focus.focus({ preventScroll: true });
      held = target;
    });
  };
  const onScroll = (event: Event) => {
    const scroller = event.target;
    if (!(scroller instanceof HTMLElement) || !scroller.contains(el)) return;
    const top = scroller.getBoundingClientRect().top + 24;
    const active = sections.filter((section) => section.getBoundingClientRect().top <= top).at(-1) ?? sections[0];
    const atBottom = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
    const section = atBottom ? sections.at(-1) : active;
    if (section) highlight(section.querySelector("h2")!.textContent!);
  };
  // Scroll does not bubble; capture observes the main pane even when it is reparented.
  document.addEventListener("scroll", onScroll, true);
  // Integrations can add controls or change their labels after a section first appears.
  const observer = new MutationObserver((changes) => {
    updateNav();
    search.scheduleRefresh(changes);
  });
  observer.observe(content, {
    childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ["hidden", "aria-hidden", "aria-label", "aria-labelledby", "aria-describedby"],
  });
  removeScrollListener = () => {
    document.removeEventListener("scroll", onScroll, true);
    for (const type of LETS_GO) document.removeEventListener(type, letGo, true);
    grown?.disconnect();
    observer.disconnect();
    search.dispose();
    if (focusSearch === search.focus) focusSearch = null;
  };
  let data: SettingsData | null = null;
  let status = "";
  let pendingSweep: boolean | null = null;
  let pendingLeadAudit: boolean | null = null;
  const leadAuditSlot = h("div", { class: "lead-audit" });
  let pendingSessions: boolean | null = null;
  let pendingCommits: boolean | null = null;
  let pendingOthers: boolean | null = null;
  let opened = false;
  const tryLog = h("ul", { class: "try-log", "aria-live": "polite" });

  let reads = 0;
  // Once left, Settings keeps nothing more: its words were kept as they were typed, and one opened
  // since may hold newer ones.
  const left = () => view !== el;
  /** Whether it read what is saved now. */
  const load = async (beforeDraw?: () => void) => {
    let fresh = false;
    if (left()) return fresh;
    const read = ++reads;
    try {
      const now = await call<SettingsData>("get_settings");
      if (left()) return fresh;
      // An older read may come back last.
      fresh = read === reads;
      if (fresh) {
        data = now;
        instructionsSaved = data.instructions;
        for (const box of boxes) box.loaded();
        if (data.autonomy_instructions?.length) setInstructionDrafts(instructionDrafts);
      }
    } catch (e) {
      status = `Can't load settings: ${plainWords(call, e, { from: "Yoke", failed: "something went wrong." })}`;
    }
    settingsLoaded = true;
    beforeDraw?.();
    draw();
    return fresh;
  };

  const save = async (fn: () => Promise<unknown>, done: string, beforeDraw?: () => void) => {
    saves++;
    try {
      await fn();
      status = done;
    } catch (e) {
      status = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't save that." });
    }
    const fresh = await load(beforeDraw);
    saves--;
    if (left()) reload?.();
    // The save is over for the boxes only once they have seen what it saved.
    else if (fresh && !saving()) for (const box of boxes) box.loaded();
  };

  // Inputs that keep their text across redraws.
  const builderUser = h("input", { name: "builder_index_username", "aria-label": "Builder Index username", autocomplete: "off", spellcheck: "false" });
  const builderKey = h("input", { type: "password", name: "builder_index_key", "aria-label": "Builder Index API key", autocomplete: "off", spellcheck: "false" });
  const builderUserKept = keptBox("builder-username", builderUser, () => data ? data.builder_index_username ?? "" : undefined, saving);
  const home = h("input", { name: "plow_home", placeholder: "default (~/.plow)", "aria-label": "Plow home", spellcheck: "false" });
  const toolInputs = Object.fromEntries(TOOLS.map((t) => [t, h("input", { name: t, "aria-label": `${t} path`, spellcheck: "false" })])) as Record<
    (typeof TOOLS)[number],
    HTMLInputElement
  >;
  const homeKept = keptBox("plow-home", home, () => data ? data.bots.plow_home ?? "" : undefined, saving);
  const toolsKept = Object.fromEntries(TOOLS.map((t) => [t, keptBox(`tool-${t}`, toolInputs[t], () => data ? data.tools[t] ?? "" : undefined, saving)])) as Record<(typeof TOOLS)[number], ReturnType<typeof keptBox>>;
  const trySelect = h("select", { "aria-label": "Bot" });
  const tryText = h("input", { placeholder: "Say hello", "aria-label": "Message to the bot" });
  const tryKept = keptEntry("try-bot", tryText);
  const ai = aiSettings(call);
  const conciergeModel = conciergeModelSection(call);
  const sharing = sharingSection(call);
  const readAloud = readAloudSection(call);
  disposeAi = () => { ai.dispose(); readAloud.dispose(); };
  const codex = codexElsewhere(call, ownProjects, () => state.status);
  const accounts = accountsSection(call, undefined, (list, sequence) => {
    if (view === el) onAccountsRead?.(list, sequence);
  }, { read: codex.read, list: (list, nowSec) => agentLimitsList(agentLimits(ownProjects(), state.status, agents.aliases, list, nowSec, codex.limits)) });
  stopMacs?.();
  const macs = macsSection(call, { list: ownProjects, forget: async (p) => (await import("./app")).forgetMac(p) }, async (id, part) => (await import("./components/dialogs")).openAddOnMac(id, part));
  const yourMacs = yourMacsSection(call, Date.now, () => signedInPerson()?.user_id ?? null);
  redrawYourMacs = yourMacs.redraw;
  stopMacs = () => { macs.stop(); yourMacs.stop(); };
  const knightwatch = knightwatchSection(call, ownProjects);
  const limits = requestLimits(call, ownProjects);
  const otherMacLogins = macLogins(call);
  const phone = phoneSection(call, signedInPerson);
  redrawPhone = phone.redraw;
  stopRoomList?.();
  const roomList = roomListSection(call);
  stopRoomList = roomList.stop;
  const onePassword = onePasswordSection(call);
  const blogs = blogSettingsSection(call);
  const yourVoice = voiceprintSection(call);
  const pushToTalk = talkKeySection(call);
  const guidelines = h("textarea", { name: "guidelines", rows: "5", "aria-label": "Guidelines", placeholder: "For example: Lead with what needs me. Keep replies short." });
  const instructions = h("textarea", { name: "instructions", rows: "8", "aria-label": "Instructions for new agents", spellcheck: "false" });
  const guidelinesKept = keptBox("guidelines", guidelines, () => data?.guidelines, saving);
  // What new agents start with as last read: an accepted update changes it without a full read.
  let instructionsSaved: string | undefined;
  const instructionsKept = keptBox("instructions", instructions, () => instructionsSaved, saving);
  const riskNames = { low: "Low", medium: "Medium", high: "High", very_high: "Very high" } as const;
  const riskInputs = Object.entries(riskNames).map(([key, name]) => ({ key: key as keyof typeof riskNames, name, input: h("textarea", { name: `risk-${key}`, rows: "3", maxlength: "8000", "aria-label": `${name} risk definition` }) }))
    .map((r) => ({ ...r, kept: keptBox(`risk-${r.key}`, r.input, () => data?.risk_levels?.[r.key], saving) }));
  const boxes = [builderUserKept, homeKept, ...Object.values(toolsKept), guidelinesKept, instructionsKept, ...riskInputs.map((r) => r.kept)];
  const mergeThreshold = h("select", { "aria-label": "Ask before merging at" }, ...Object.entries(riskNames).map(([key, name]) => h("option", { value: key.replace("_", "-") }, name)));
  let risksSaving = false;
  let switchSaving = false;
  const autonomySlider = h("input", { type: "range", class: "autonomy-slider", min: "0", max: "4", step: "1", value: "2", "aria-label": "How autonomous should Yoke be?", "aria-describedby": "autonomy-level-help" });
  const actionThreshold = h("select", { "aria-label": "Ask before other actions at" }, ...Object.entries(riskNames).map(([key, name]) => h("option", { value: key.replace("_", "-") }, name)));
  const automaticDeploys = h("input", { type: "checkbox", "aria-label": "Automatic deploys" });
  const ownerMerges = h("input", { type: "checkbox", "aria-label": "Merge what Admins ask for without asking me", "aria-describedby": "owner-merges-help" });
  const othersTask = h("input", { type: "checkbox", "aria-label": "Let people task my own agents without asking me", "aria-describedby": "others-task-help" });
  const autonomyTitle = h("strong", { class: "autonomy-title" });
  const autonomyDescription = h("p", { class: "help", id: "autonomy-level-help" });
  const overrides = h("ul", { class: "autonomy-overrides", "aria-label": "Autonomy overrides" });
  const track = h("div", { class: "autonomy-track" }, autonomySlider);
  const levelInstructions = h("textarea", { name: "autonomy-instructions", rows: "6", maxlength: "8000", spellcheck: "false" });
  const levelInstructionsLabel = h("span", {});
  const levelInstructionsNote = h("p", { class: "help" });
  // Unsaved edits per level, so moving the slider away and back keeps them.
  let instructionDrafts: InstructionDrafts = Object.fromEntries(AUTONOMY_LEVELS.flatMap(({ code }) => {
    const words = settingsDraft(`autonomy-${code}`);
    return words === undefined ? [] : [[code, words]];
  }));
  /** The levels whose wording differs from what is saved. */
  const unsavedLevels = () => AUTONOMY_LEVELS.filter(({ code }) => instructionsToSave(data?.autonomy_instructions ?? [], instructionDrafts, code) !== null);
  const levelsNote = unsavedNote(() => {
    setInstructionDrafts({});
    drawInstructions();
    levelInstructions.focus();
  });
  // The note names each level: the slider may be on another one.
  const drawLevelsNote = () => {
    const names = unsavedLevels().map((l) => l.name);
    levelsNote.show(names.length ? `Agent instructions not saved yet at ${names.join(", ")}.` : null);
  };
  const setInstructionDrafts = (to: InstructionDrafts) => {
    if (left()) return;
    instructionDrafts = to;
    const levels = data?.autonomy_instructions ?? [];
    for (const { code } of AUTONOMY_LEVELS) keepSettingsDraft(`autonomy-${code}`, instructionsToSave(levels, to, code) === null ? null : to[code] ?? null);
    drawLevelsNote();
  };
  const shownLevel = () => AUTONOMY_LEVELS[Number(autonomySlider.value)];
  // The shown level's instructions as loaded; none when they couldn't be read.
  const shownSaved = () => data?.autonomy_instructions?.find(l => l.level === shownLevel().code);
  const drawInstructions = () => {
    const profile = shownLevel(), levels = data?.autonomy_instructions ?? [];
    const saved = shownSaved();
    levelInstructionsLabel.textContent = `Agent instructions at ${profile.name}`;
    levelInstructions.setAttribute("aria-label", `Agent instructions at ${profile.name}`);
    levelInstructions.value = shownInstructions(levels, instructionDrafts, profile.code);
    levelInstructions.disabled = risksSaving || !saved;
    useDefault.disabled = !saved || levelInstructions.value.trim() === saved.default.trim();
    levelInstructionsNote.textContent = data?.autonomy_instructions_error
      ?? (saved?.custom ? "Your wording. It opens every message to an agent while this level is saved." : "Yoke's wording for this level, from its thresholds; it follows a changed threshold once you save. It opens every message to an agent while this level is saved; edit it to use your own.");
    drawLevelsNote();
  };
  levelInstructions.addEventListener("input", () => {
    setInstructionDrafts({ ...instructionDrafts, [shownLevel().code]: levelInstructions.value });
    const saved = data?.autonomy_instructions?.find(l => l.level === shownLevel().code);
    useDefault.disabled = !saved || levelInstructions.value.trim() === saved.default.trim();
  });
  const useDefault = btn("Use Yoke's wording", () => {
    const saved = data?.autonomy_instructions?.find(l => l.level === shownLevel().code);
    if (!saved) return;
    setInstructionDrafts({ ...instructionDrafts, [saved.level]: saved.default });
    drawInstructions();
  }, "autonomy-instructions-default");
  let autonomyLoaded = false;
  // Only YOLO lets an Owner's request merge, so below it there is nothing to choose.
  const drawOwnerMerges = () => { ownerMerges.disabled = risksSaving || !data?.risk_levels || !!data.risk_levels_error || shownLevel().code !== "yolo"; };
  const updateAutonomy = () => {
    const index = Number(autonomySlider.value), profile = AUTONOMY_LEVELS[index];
    const custom = autonomyOverrides(index, mergeThreshold.value as RiskCode, actionThreshold.value as RiskCode, automaticDeploys.checked, ownerMerges.checked, othersTask.checked);
    drawOwnerMerges();
    const label = profile.name + (custom.length ? "-ish" : "");
    autonomyTitle.textContent = label;
    autonomyDescription.textContent = (custom.length ? `${profile.name} defaults: ` : "") + profile.description;
    autonomySlider.setAttribute("aria-valuetext", label);
    track.classList.toggle("custom", custom.length > 0);
    overrides.replaceChildren(...custom.map(text => h("li", {}, text)));
    overrides.hidden = !custom.length;
    drawInstructions();
  };
  autonomySlider.addEventListener("input", () => {
    slideTo(autonomySlider, Number(autonomySlider.value));
    const profile = shownLevel();
    mergeThreshold.value = profile.merge;
    actionThreshold.value = profile.act;
    automaticDeploys.checked = profile.deploy;
    ownerMerges.checked = othersTask.checked = profile.code === "yolo";
    updateAutonomy();
  });
  for (const input of [mergeThreshold, actionThreshold, automaticDeploys, ownerMerges, othersTask]) input.addEventListener("change", updateAutonomy);
  const setRiskSaving = (busy: boolean) => {
    risksSaving = busy;
    for (const input of [autonomySlider, mergeThreshold, actionThreshold, automaticDeploys, othersTask]) input.disabled = busy || !data?.risk_levels || !!data.risk_levels_error;
    drawOwnerMerges();
    levelInstructions.disabled = busy || !data?.risk_levels || !!data.risk_levels_error || !shownSaved();
    for (const button of el.querySelectorAll<HTMLButtonElement>(".save-risk-levels, .save-autonomy")) button.disabled = busy || (button.classList.contains("save-autonomy") && (!data?.risk_levels || !!data.risk_levels_error));
  };
  const autonomySave = btn("Save autonomy", async () => {
    if (risksSaving || !data?.risk_levels || data.risk_levels_error) return;
    const definitions = { ...data.risk_levels, autonomy: AUTONOMY_LEVELS[Number(autonomySlider.value)].code, ask_before_merging_at: mergeThreshold.value, ask_before_acting_at: actionThreshold.value, automatic_deploys: automaticDeploys.checked, owner_merges: shownLevel().code === "yolo" && !ownerMerges.checked ? false : null, others_task: othersTask.checked === (shownLevel().code === "yolo") ? null : othersTask.checked };
    // Every level with an unsaved edit, not only the one shown: the slider keeps each level's.
    const pending = AUTONOMY_LEVELS.flatMap(p => {
      const text = instructionsToSave(data?.autonomy_instructions ?? [], instructionDrafts, p.code);
      return text === null ? [] : [{ level: p.code, text }];
    });
    setRiskSaving(true);
    try {
      await save(async () => {
        await call("set_risk_levels", { definitions });
        for (const one of pending) {
          await call("set_autonomy_instructions", one);
          const { [one.level]: _, ...rest } = instructionDrafts;
          setInstructionDrafts(rest);
        }
        // Levels that couldn't be read weren't saved either: what is kept for them stays.
        if (data?.autonomy_instructions?.length) setInstructionDrafts({});
      }, "Saved autonomy.", drawInstructions);
    }
    finally { setRiskSaving(false); }
  }, "save-autonomy");
  const docsNote = h("span", { "aria-live": "polite" });
  const docsLink = btn("Who answers for your agents", () => {
    docsNote.textContent = "";
    void call("open_url", { url: AUTONOMY_DOCS_URL }).catch(() => (docsNote.textContent = ` Couldn't open it: ${AUTONOMY_DOCS_URL.replace("https://", "")}`));
  }, "link");
  // Not a label: a click on the field's name would press its ? rather than reach the slider.
  const autonomyName = h("span", { class: "field-name" }, "Autonomy level");
  const autonomyField = withHelpAsk(h("div", { class: "field" }, autonomyName, autonomyTitle, track), autonomyName, "the autonomy level");
  const autonomySection = h("section", { class: "autonomy" },
    h("h2", {}, "Autonomy"), autonomyField,
    h("div", { class: "autonomy-levels", "aria-hidden": "true" }, ...AUTONOMY_LEVELS.map(p => h("span", {}, p.name))),
    autonomyDescription, overrides,
    h("label", { class: "field autonomy-instructions" }, levelInstructionsLabel, levelInstructions),
    levelInstructionsNote,
    levelsNote.el,
    h("div", { class: "row" }, useDefault),
    h("details", {}, h("summary", {}, "Fine-tune this level"),
      h("label", { class: "field" }, "Ask before merging at", mergeThreshold),
      h("label", { class: "field" }, "Ask before other actions at", actionThreshold),
      h("label", { class: "check" }, automaticDeploys, "Automatic deploys"),
      h("p", { class: "help" }, "Risk thresholds still apply to automatic deploys. Overrides replace this level’s defaults."),
      h("label", { class: "check" }, ownerMerges, "Merge what Admins ask for without asking me"),
      h("p", { class: "help", id: "owner-merges-help" }, "Only at YOLO, and only for people let in to the project as an Admin, whether by you or by another Admin. Their PRs merge below your merge threshold, after checks and review. At or above it, they wait for you."),
      h("label", { class: "check" }, othersTask, "Let people task my own agents without asking me"),
      h("p", { class: "help", id: "others-task-help" }, "For agents of yours that you added to a project someone else runs. On, a message to one from anyone there who can write starts it without your Approve, on this Mac and your login. Off, each message waits for your Approve, except from people you let through for one agent in its Autonomy, whose messages never wait for it: remove them there to hold theirs too. On by default only at YOLO. An agent you gave a level of its own keeps to that: at YOLO it starts without your Approve, below that each message waits. Turned off at YOLO, messages to every agent of yours wait, with that same exception.")),
    leadAuditSlot,
    h("details", {}, h("summary", {}, "What each level means"), h("dl", {}, ...AUTONOMY_LEVELS.flatMap(p => [h("dt", {}, p.name), h("dd", {}, p.description)]))),
    settingsHelp("Changes apply to agents' next ticket after Save. Checks, reviews and explicit instructions still apply. Unrecoverable loss always needs approval."),
    h("p", { class: "help" }, "YOLO stays off until you save it, and saving another level turns it off. At YOLO, requests from people in your projects go to your agents without your Approve, including ones already waiting, except agents you set to another level. PRs an Admin asked for merge below your merge threshold without asking you; Fine-tune this level turns that off. You answer for what your agents do, whoever asked. ", docsLink, docsNote),
    h("div", { class: "row" }, autonomySave));
  autonomySection.append(limits.element);
  // The replacements table as edited; saved whole on each change.
  let replacements: Replacement[] | null = null;
  const replacementRows = h("tbody");
  const replacementTable = h("table", { class: "replacements" }, h("thead", {}, h("tr", {}, h("th", {}, "Heard"), h("th", {}, "Write"), h("th", {}))), replacementRows);
  replacementTable.hidden = true;
  // Compared as saved: trimmed, without the rows that say nothing to listen for.
  const rowsText = (rows: Replacement[]) => JSON.stringify(rows.map((r) => [r.heard.trim(), r.write.trim()]));
  const replacementsNote = unsavedNote(() => {
    replacements = (data?.replacements ?? []).map((r) => ({ ...r }));
    checkReplacements();
    drawReplacements();
  });
  const replacementsSave = btn("Save", () => saveReplacements());
  replacementsNote.el.append(" ", replacementsSave);
  const checkReplacements = () => {
    // A row added and still blank is nothing to keep.
    const rows = (replacements ?? []).filter((r) => r.heard.trim() || r.write.trim());
    const unsaved = rowsText(rows) !== rowsText(data?.replacements ?? []);
    keepSettingsDraft("replacements", unsaved ? JSON.stringify(rows) : null);
    replacementsNote.show(!unsaved ? null : rows.some((r) => !r.heard.trim()) ? "Not saved yet: a row needs its Heard words." : "Not saved yet.");
  };
  // One save at a time, in order, so a quick edit then removal can't land out of order.
  let replacementSaves: Promise<void> = Promise.resolve();
  const saveReplacements = () => {
    const rows = (replacements ?? []).filter((r) => r.heard.trim()).map((r) => ({ ...r }));
    replacementSaves = replacementSaves.catch(() => {}).then(() => save(() => call("set_replacements", { rows }), "Saved text replacements."));
  };
  const drawReplacements = () => {
    replacementTable.hidden = !replacements?.length;
    replacementRows.replaceChildren(
      ...(replacements ?? []).map((r, i) => {
        const cell = (key: keyof Replacement, label: string) => {
          const input = h("input", { "aria-label": `${label}, row ${i + 1}`, spellcheck: "false" });
          input.value = r[key];
          input.addEventListener("input", () => { r[key] = input.value; checkReplacements(); });
          input.addEventListener("change", saveReplacements);
          return h("td", {}, input);
        };
        const remove = btn("Remove", () => {
          replacements!.splice(i, 1);
          drawReplacements();
          saveReplacements();
        }, "danger");
        remove.setAttribute("aria-label", `Remove row ${i + 1}`);
        return h("tr", {}, cell("heard", "Heard"), cell("write", "Write"), h("td", {}, remove));
      }),
    );
  };
  const addReplacement = () => {
    replacements = [...(replacements ?? []), { heard: "", write: "" }];
    drawReplacements();
    replacementRows.querySelector<HTMLInputElement>("tr:last-child input")?.focus();
  };
  const assumed = assumedOwners(call, (id, cook) => {
    const p = ownProjects().find((p) => p.id === id);
    return p ? `${agentName(p, { name: cook, role: cook === "sous" ? "sous" : undefined }, agents.aliases[id])} (${p.name})` : cook;
  });
  const instructionUpdates = instructionUpdatesSection(call, () => {
    if (left()) return reload?.();
    void call<SettingsData>("get_settings")
      .then((s) => {
        if (left()) return reload?.();
        instructionsSaved = s.instructions;
        instructionsKept.loaded();
        if (!instructionsKept.note.hidden) {
          status = "The instructions above have unsaved edits, so they don't show that update yet. Save writes over it.";
          draw();
        }
      })
      .catch(() => {});
  });

  const addEvent = (e: BotEvent) => {
    const li =
      e.kind === "reply"
        ? h("li", { class: "reply" }, h("b", {}, e.from), " ", e.message.body)
        : h("li", { class: e.kind === "error" ? "error" : "note" }, eventLine(e));
    tryLog.append(li);
  };

  const sendTry = () => {
    const a = trySelect.value;
    const text = tryText.value.trim();
    if (!a || !text) return;
    cancelTry?.();
    let cancelled = false;
    cancelTry = () => (cancelled = true);
    tryLog.replaceChildren(h("li", { class: "me" }, h("b", {}, "You"), ` @${a} ${text}`));
    tryKept.sent();
    runBotExchange(
      a,
      text,
      { call: (c, args) => call(c, args), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now() },
      addEvent,
      () => cancelled || !el.isConnected,
    );
  };
  tryText.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") sendTry();
  });

  function draw() {
    if (left()) return;
    const d = data;
    limits.refresh();
    const aliases = d ? Object.entries(d.bots.aliases) : [];
    if (d && replacements === null) {
      replacements = keptReplacements() ?? (d.replacements ?? []).map((r) => ({ ...r }));
      drawReplacements();
      if (d.replacements_moved) status = `Couldn't read your text replacements, so Yoke set the file aside: ${d.replacements_moved}`;
    }
    if (d) checkReplacements();
    if (d?.risk_levels && !autonomyLoaded) {
      const saved = autonomyState(d.risk_levels);
      slideTo(autonomySlider, saved.index);
      mergeThreshold.value = saved.merge;
      actionThreshold.value = saved.act;
      automaticDeploys.checked = saved.deploy;
      ownerMerges.checked = saved.owners;
      othersTask.checked = saved.others;
      autonomyLoaded = true;
      updateAutonomy();
    }
    builderKey.placeholder = d?.builder_index_has_key ? "Saved in the Keychain" : "Paste your API key";
    const keep = trySelect.value;
    trySelect.replaceChildren(...aliases.map(([a]) => h("option", { value: a }, `@${a}`)));
    if (aliases.some(([a]) => a === keep)) trySelect.value = keep;

    const autoBox = h("input", { type: "checkbox", name: "auto_update" });
    autoBox.checked = d?.auto_update ?? true;
    autoBox.addEventListener("change", () => {
      const on = autoBox.checked;
      save(() => call("set_auto_update", { on }), on ? "Yoke will check for updates automatically." : "Automatic update checks are off.");
    });

    const switchAt = h("select", { name: "switch_at", "aria-label": "Move running agents at" },
      ...SWITCH_CHOICES.map((p) => h("option", { value: String(p) }, p ? `${p}%` : "Off")));
    switchAt.value = String(d?.switch_at ?? 90);
    switchAt.disabled = switchSaving;
    switchAt.addEventListener("change", () => {
      if (switchSaving) return;
      const percent = Number(switchAt.value);
      switchSaving = true;
      switchAt.disabled = true;
      void save(async () => {
        const saved = await call<number>("set_switch_at", { percent });
        onSwitchAtSaved?.(saved);
      },
        percent ? `Yoke will move running agents at ${percent}% of an account's limit.` : "Yoke will move only agents already paused on a limit.",
        () => { switchSaving = false; });
    });

    const movePausedBox = h("input", { type: "checkbox", name: "move_paused" });
    movePausedBox.checked = d?.move_paused ?? false;
    movePausedBox.addEventListener("change", () => {
      const on = movePausedBox.checked;
      void save(async () => {
        const saved = await call<boolean>("set_move_paused", { on });
        onMovePausedSaved?.(saved);
      }, on ? "Yoke will move agents paused on a limit to another of your accounts, unless their limit resets within 15 minutes." : "Agents paused on a limit stay paused until you move or resume them.");
    });

    const retireBox = h("input", { type: "checkbox", name: "auto_retire" });
    retireBox.checked = autoRetire.on;
    const delay = h("select", { name: "auto_retire_delay", "aria-label": "Retire after" }, ...[DEFAULT_DELAY_MS, 3600_000, 2 * 3600_000, 4 * 3600_000, 8 * 3600_000].map((ms) => h("option", { value: String(ms) }, shortTime(ms))));
    delay.value = String(autoRetire.delayMs);
    const saveRetire = () => {
      autoRetire.on = retireBox.checked;
      setDelay(autoRetire, Number(delay.value));
      saveAutoRetire(autoRetire);
    };
    const retireIn = ownProjects().map((p) => {
      const chosen = optIn(autoRetire, ownProjects());
      const box = h("input", { type: "checkbox", name: `auto_retire_${p.id}` });
      box.checked = chosen.has(p.id);
      box.addEventListener("change", () => {
        if (box.checked) chosen.add(p.id);
        else chosen.delete(p.id);
        saveAutoRetire(autoRetire);
      });
      return h("label", { class: "check" }, box, p.kitchen.host === "local" ? p.name : `${p.name}, on ${p.kitchen.host}`);
    });
    retireBox.addEventListener("change", saveRetire);
    delay.addEventListener("change", saveRetire);

    const sweepBox = h("input", { type: "checkbox", name: "backlog_sweep" });
    sweepBox.checked = pendingSweep ?? d?.backlog_sweep ?? false;
    sweepBox.disabled = d === null || pendingSweep !== null;
    sweepBox.addEventListener("change", () => {
      if (!d || pendingSweep !== null) return;
      const enabled = sweepBox.checked;
      pendingSweep = enabled;
      sweepBox.disabled = true;
      void save(() => call("set_backlog_sweep", { enabled }), "", () => { pendingSweep = null; });
    });

    const leadAuditBox = h("input", { type: "checkbox", name: "lead_audit" });
    leadAuditBox.checked = pendingLeadAudit ?? d?.lead_audit ?? false;
    leadAuditBox.disabled = d === null || pendingLeadAudit !== null;
    leadAuditBox.addEventListener("change", () => {
      if (!d || pendingLeadAudit !== null) return;
      const on = leadAuditBox.checked;
      pendingLeadAudit = on;
      leadAuditBox.disabled = true;
      void save(() => call("set_lead_audit", { on }), "", () => { pendingLeadAudit = null; });
    });
    leadAuditSlot.replaceChildren(
      h("label", { class: "check" }, leadAuditBox, "Audit the Concierge's answers to me every hour"),
      settingsHelp("Once an hour, Yoke sends the hour's messages from you to each project's Concierge, with its answers, to another of the project's agents. It scores how much admin you did that the Concierge should have, and files a task for each lesson it learns. The score shows in the project's chat. That agent sends what it reads to its own model provider. Stop and AI off pause it."),
    );

    const sessionsBox = h("input", { type: "checkbox", name: "agent_sessions" });
    sessionsBox.checked = pendingSessions ?? d?.agent_sessions ?? true;
    sessionsBox.disabled = d === null || pendingSessions !== null;
    sessionsBox.addEventListener("change", () => {
      if (!d || pendingSessions !== null) return;
      const on = sessionsBox.checked;
      pendingSessions = on;
      sessionsBox.disabled = true;
      void save(async () => {
        await call("set_agent_sessions", { on });
        reloadAgentSessions();
      },
        on ? "Your Shipped chart counts your agent sessions." : "Your Shipped chart no longer counts your agent sessions, and Yoke deleted what it kept of them.",
        () => { pendingSessions = null; });
    });

    const commitsBox = h("input", { type: "checkbox", name: "commit_sessions" });
    commitsBox.checked = pendingCommits ?? d?.commit_sessions ?? false;
    commitsBox.disabled = d === null || pendingCommits !== null || pendingOthers !== null;
    commitsBox.addEventListener("change", () => {
      if (!d || pendingCommits !== null) return;
      const on = commitsBox.checked;
      pendingCommits = on;
      commitsBox.disabled = othersBox.disabled = true;
      void save(() => call("set_commit_sessions", { on }),
        on ? "Yoke matches your pull requests' commits to agent sessions, starting now." : "Yoke no longer matches commits to agent sessions, and deleted what it kept.",
        () => { pendingCommits = null; });
    });

    const othersBox = h("input", { type: "checkbox", name: "commit_sessions_others" });
    othersBox.checked = pendingOthers ?? d?.commit_sessions_others ?? false;
    othersBox.disabled = pendingCommits !== null || pendingOthers !== null;
    othersBox.addEventListener("change", () => {
      if (pendingCommits !== null || pendingOthers !== null) return;
      const on = othersBox.checked;
      pendingOthers = on;
      commitsBox.disabled = othersBox.disabled = true;
      void save(() => call("set_commit_sessions_others", { on }),
        on ? "Yoke matches commits on your other Macs too, starting now." : "Yoke no longer matches commits on your other Macs, and deleted what came from them.",
        () => { pendingOthers = null; });
    });
    const matchesOthers = d?.commit_sessions && (d.commit_sessions_others || ownProjects().some((p) => isRemote(p.kitchen.host)));

    const builderBox = h("input", { type: "checkbox", name: "builder_index" });
    builderBox.checked = d?.builder_index ?? false;
    builderBox.disabled = typeof d?.builder_index !== "boolean";
    builderBox.addEventListener("change", () => {
      const on = builderBox.checked;
      builderBox.disabled = true;
      void save(() => call("set_builder_index", { on }), on ? "Saved. Yoke reports this Mac's token use about every two hours while this is on." : "Saved. Yoke won't report this Mac's token use.");
    });

    const builderSave = btn("Save account", () => {
      const username = builderUser.value;
      const key = builderKey.value;
      void save(async () => {
        await call("set_builder_index_account", { username, key });
        builderKey.value = "";
      }, "Saved your Builder Index account.");
    }, "builder-index-save");
    builderSave.disabled = typeof d?.builder_index !== "boolean";
    const builderKnown = !!(d?.builder_index || d?.builder_index_username || d?.builder_index_has_key);
    const builderForget = builderKnown
      ? btn("Turn off and forget", () => {
          builderKey.value = "";
          void save(() => call("forget_builder_index").then(() => (builderUser.value = "")), "Turned off. Your Builder Index username and API key are gone from this Mac. Reports already sent stay on the Builder Index.");
        }, "builder-index-forget danger")
      : null;
    const builderWaiting = d?.builder_index_waiting ? h("p", { class: "notice builder-index-waiting", role: "status" }, d.builder_index_waiting) : null;

    const sendBoxes = ownProjects().map((p) => {
      const box = h("input", { type: "checkbox", name: `sparkle_${p.id}` });
      box.checked = d?.sparkle?.projects.includes(p.id) ?? false;
      box.addEventListener("change", () => {
        const on = box.checked;
        save(() => call("set_sparkle", { id: p.id, on }), on ? `${p.name}'s chat, agent conversations and their terminal sessions will go to Sparkle when you open Memory.` : `${p.name}'s chat, agent conversations and their terminal sessions no longer go to Sparkle.`);
      });
      // Ticked before agents' conversations or terminal sessions were named: those wait for the host's OK in Memory.
      const agentsWait = box.checked && !(d?.sparkle?.agent_projects ?? []).includes(p.id);
      const sessionsWait = box.checked && !(d?.sparkle?.transcript_projects ?? []).includes(p.id);
      const label = agentsWait ? `${p.name}: chat (approve agents in Memory)`
        : sessionsWait ? `${p.name}: chat + agents (approve sessions in Memory)`
        : `${p.name}: chat + agents + sessions`;
      box.setAttribute("aria-label", `${label}. ` + (agentsWait ? `Send ${p.name}'s chat to Sparkle; agents' conversations and their terminal sessions wait for approval in Memory`
        : sessionsWait ? `Send ${p.name}'s chat and agent conversations to Sparkle; their terminal sessions wait for approval in Memory`
        : `Send ${p.name}'s chat, agent conversations and their terminal sessions to Sparkle`));
      return h("label", { class: "check" }, box, label);
    });
    const keyControl = d?.sparkle?.has_key
      ? h("div", { class: "field" }, "Legacy Sparkle key", h("div", { class: "row" },
          h("span", { role: "status", "aria-label": "Sparkle API key status" }, "Saved in Keychain; used when credits aren't available"),
          btn("Remove", () => void save(() => call("set_sparkle_key", { key: "" }), "Removed the legacy Sparkle key."), "danger"),
        ))
      : null;

    const dragBox = h("input", { type: "checkbox", name: "drag_capture" });
    dragBox.checked = dragCaptureOn();
    dragBox.addEventListener("change", () => setDragCapture(dragBox.checked));

    const parts: (Node | null)[] = [
      status ? h("p", { class: "notice" }, status) : null,
      keepImprovingSection(),
      autonomySection,
      conciergeModel,
      sharing,
      ai.element,
      h("section", {}, h("h2", {}, "Appearance"), themeChoices(), settingsHelp("System follows this Mac's light or dark setting, and changes when it does.")),
      h("section", {}, h("h2", {}, "Keyboard shortcuts"), oneKeyChoice("settings"), settingsHelp("F finds, C opens Chat and B opens Build. They wait while you type, and while a dialog, a menu or a sketch is open. Press ⌘/ for every shortcut.")),
      readAloud.element,
      sendKeySection(),
      h(
        "section",
        {},
        h("h2", {}, "Guidelines"),
        settingsHelp("How you like your Concierges to work and reply. Yoke adds these to every message you send from this Mac."),
        guidelines,
        guidelinesKept.note,
        h("div", { class: "row" }, btn("Save", () => save(() => call("set_guidelines", { text: guidelines.value }), "Saved guidelines."))),
      ),
      h("section", {}, h("h2", {}, "Drag to capture"),
        h("label", { class: "check" }, dragBox, "Dragging over empty space in Yoke takes a picture of that area"),
        settingsHelp("Experimental. The picture opens with buttons to copy it, save it, draw on it, share it, ask about it or record the area as a video. With this off, dragging never opens it. You can still select text, move cards and take a screenshot from the message box.")),
      h("section", {},
        h("h2", {}, "Risk levels"),
        settingsHelp("Your Concierges use these definitions to rate every task they file. Changes apply to their next message."),
        d?.risk_levels_error ? h("p", { class: "notice" }, d.risk_levels_error) : null,
        settingsDetails("Definitions", ...riskInputs.flatMap(({ name, input, kept }) => [h("label", {}, name, input), kept.note]),
        h("div", { class: "row" }, btn("Save risk levels", async () => {
          if (risksSaving) return;
          setRiskSaving(true);
          const definitions = { ...data?.risk_levels, ...Object.fromEntries(riskInputs.map(({ key, input }) => [key, input.value])) };
          try {
            await save(() => call("set_risk_levels", { definitions }), "Saved risk levels.");
          } finally {
            setRiskSaving(false);
          }
        }, "save-risk-levels"))),
      ),
      accounts,
      otherMacLogins,
      phone.element,
      roomList.el,
      h(
        "section",
        {},
        h("h2", {}, "Text replacements"),
        settingsHelp("Words the dictation keeps getting wrong, such as a name. Yoke writes them your way in everything you dictate, as you speak. Matches whole words in any capitalization: Heard \u201cDrodeo\u201d, Write \u201cDROdio\u201d."),
        replacementTable,
        replacementsNote.el,
        h("div", { class: "row" }, btn("Add replacement", addReplacement)),
      ),
      h("section", { class: "settings-macs" }, h("h2", {}, "Macs"), fleetSection(call), yourMacs.element, macs.element),
      autoscaleSection(call),
      buildCleanupSection(call),
      yourVoice,
      pushToTalk,
      h(
        "section",
        {},
        h("h2", {}, "Agents"),
        settingsHelp("Every agent you add from now on starts with these. Agents you already have keep theirs: to change one, use the ⋯ beside it in the Agents panel."),
        settingsDetails("Instructions", instructions, instructionsKept.note,
        h("div", { class: "row" }, btn("Save", () => {
          void save(() => call("set_default_instructions", { text: instructions.value }), "Saved the instructions for new agents.");
        }))),
        instructionUpdates,
        assumed,
      ),
      h(
        "section",
        {},
        h("h2", {}, "Memory"),
        h("p", { class: "help" }, "Send selected projects to Sparkle."),
        settingsHelp("Memory sends a project's chat to Sparkle (sparkle.ai), including your agents' conversations, tickets and reports, and their terminal sessions, only when someone opens Memory. Passwords, API keys and invite links are hidden before any of it is kept or sent, though Yoke can miss one. It sends Library text only when the owner chooses to find memories in it. For either, turn a project on here and make sure AI Enabled is on. Library text also requires Yoke credits. Chat is sent if credits are available or you saved a Sparkle key in an earlier version. Memory costs 3 credits per minute of Sparkle's measured text use. With your own key, Sparkle bills your own account for chat. Sparkle keeps what it's sent."),
        ...sendBoxes,
        keyControl,
        momentNoise(call, ownProjects()),
        otherMemory(call),
      ),
      h(
        "section",
        { class: "integrations" },
        h("h2", {}, "Integrations"),
        h("h3", {}, "Builder Index"),
        h("p", { class: "help" }, "Share how much you use Claude Code and Codex with the Builder Index on aiworthusing.com. Its first report covers your last 180 days of token use, and each after it the last 7."),
        h("label", { class: "check" }, builderBox, "Report this Mac's token use to the Builder Index"),
        builderWaiting,
        h("label", { class: "field" }, "Username", builderUser),
        builderUserKept.note,
        h("label", { class: "field" }, "API key", builderKey),
        h("p", { class: "help" }, "Reporting needs your Builder Index username and API key. The key is kept in this Mac's Keychain, never in Yoke's files, and Yoke never shows it again."),
        h("div", { class: "row" }, builderSave, builderForget),
        settingsHelp(
          "About every two hours while this is on, Yoke sends the Builder Index your username, an id for this Mac made from its hardware id and your username, and for each of the last 7 days (180 days in its first report) the input, output and cached tokens of every Claude Code and Codex account it finds on this Mac, totalled per model and marked Claude Code or Codex.",
          "It never sends a prompt, a reply, a folder, a file name, a sign-in, a cost or anything else about this Mac, and nothing while this is off, while everything is stopped, or while AI Enabled is off. What it sent stays on the Builder Index: turning this off stops new reports but doesn't delete those. Each report is a line in builder-index.jsonl in Yoke's folder.",
        ),
      ),
      knightwatch,
      onePassword,
      blogs,
      orphanPreviews(call),
      usageSection(),
      h("section", {},
        h("h2", {}, "What leaves the Mac"),
        h("p", { class: "help" }, "Plow sends to chat participants. Handoffs are logged; delivered messages cannot be recalled."),
        settingsHelp("Plow: messages and project work sent to a configured alias go through this Mac's Plow agent line to that chat's participants, including other people or agents. The Concierge may send work on its own. Yoke logs every Concierge handoff and its delivery outcome in the project thread. Delivery can be unknown; Yoke never automatically resends. Delivered messages cannot be recalled. Yoke never reads Plow's credential."),
      ),
      h(
        "section",
        {},
        h("h2", {}, "Plow"),
        settingsHelp("Bots in Plow chats (add them with Add agents in the Agents panel) are reached through this Mac's Plow agent line. Yoke never reads or shows its credential."),
        h(
          "label",
          { class: "field" },
          "Plow home (the folder holding agent.env)",
          h("span", { class: "row" }, home, btn("Save", () => save(() => call("set_plow_home", { path: home.value.trim() || null }), "Saved Plow home."))),
        ),
        homeKept.note,
      ),
      aliases.length
        ? h(
            "section",
            {},
            h("h2", {}, "Try a bot"),
            h("p", { class: "help" }, "Sends a real message to that chat."),
            h("div", { class: "row" }, trySelect, tryText, btn("Send", sendTry, "primary")),
            tryLog,
          )
        : null,
      h("section", { class: "stop-note" }, h("h2", {}, "Stop everything"), ...stopNote(stop.state).map((line) => h("p", { class: "help" }, line))),
      h(
        "section",
        {},
        h("h2", {}, "Updates"),
        h("label", { class: "check" }, autoBox, "Check for updates automatically"),
        settingsHelp("A new version downloads in the background, and Yoke asks before restarting into it. With this off, use Check for updates in the account menu."),
      ),
      h(
        "section",
        {},
        h("h2", {}, "Shipped chart"),
        h("label", { class: "check" }, sessionsBox, "Count agent sessions on this Mac, yours and your agents'"),
        settingsHelp("Yoke reads each session's start time, folder and message count from this Mac's agent history, never what was said. It keeps them on this Mac and shows them only on your own row of a project's Shipped chart. Turning this off deletes what it kept."),
      ),
      h(
        "section",
        {},
        h("h2", {}, "Pull requests"),
        h("label", { class: "check" }, commitsBox, "Match commits to agent sessions on this Mac"),
        settingsHelp("Once an hour, Yoke reads your pull requests from GitHub and looks through the Claude Code and Codex conversations on this Mac, yours and your agents', for their commits. It keeps which session and agent made each one, never the words, and only on this Mac. Turning this off deletes what it kept."),
        ...(matchesOthers ? [
          h("label", { class: "check" }, othersBox, "Also on my other Macs"),
          settingsHelp("Yoke looks the same way on each of your other Macs that run agents, over SSH. The commits' times, subjects and session links go there, and only which session and agent made each one comes back. Turning this off deletes what came from those Macs."),
        ] : []),
        d?.commit_sessions && d.commit_sessions_old_kitchen
          ? h("p", { class: "help", role: "status" }, "The software that runs your swarm needs an update before Yoke can match commits. Yoke tries again every hour.")
          : null,
      ),
      h(
        "section",
        {},
        h("h2", {}, "Help"),
        settingsHelp("Something wrong? Send a report to the Yoke team. You see exactly what's sent first."),
        btn("Report a problem", openReport),
      ),
      h(
        "section",
        {},
        h("h2", {}, "Idle agents"),
        h("label", { class: "check" }, retireBox, "Retire an agent idle with nothing queued after ", delay, " in:"),
        h("div", { class: "retire-in", role: "group", "aria-label": "Projects whose idle agents are retired" }, ...retireIn),
        settingsHelp(`Its ⋯ menu says how long is left. Choose Keep there to pin it. An agent with a job still running, a task in progress or an open pull request is kept however long it's idle, and so is one Yoke can't check. A follow-up message that Yoke still has to send again keeps its agent for up to a day. A reviewer, or an agent with no set role, stays at least ${shortTime(STANDBY_MS)}. The Concierge is never retired, and hears of each agent that is.`),
        h("label", { class: "check" }, sweepBox, "Review blocked tasks and assign ready work"),
        h("p", { class: "help" }, "Every 15 minutes, Yoke checks projects with Keep improving on and follows your Autonomy settings when it unblocks tasks or helps available agents start work."),
      ),
      h(
        "section",
        {},
        h("h2", {}, "Usage limits"),
        h("label", {}, "Move running agents to another of your accounts when theirs reaches ", switchAt),
        h("label", { class: "check" }, movePausedBox, "Also move agents already paused on a limit"),
        settingsHelp("Yoke moves one agent at a time, to an account of yours that's under this or 80%, whichever is lower, and offers Move back for the latest move. A replacement takes over the pending tickets and starts a new conversation under a new name, so a paused agent's queued tickets, however old, start again. On its own, Yoke lets an agent whose limit resets within 15 minutes wait for it instead, and resumes an agent on its own account once its limit has reset. To keep one agent paused, open its ⋯ menu and choose Keep paused on its limit."),
      ),
      h(
        "section",
        {},
        h("h2", {}, "Tool paths on this Mac"),
        settingsHelp("Found at startup. Clear one to look it up again."),
        settingsDetails("Paths", ...TOOLS.flatMap((t) => [
          h(
            "label",
            { class: "field" },
            t,
            h(
              "span",
              { class: "row" },
              toolInputs[t],
              btn("Save", () => save(() => call("set_tool_path", { tool: t, path: toolInputs[t].value.trim() || null }), `Saved ${t} path.`)),
            ),
          ),
          toolsKept[t].note,
        ])),
      ),
    ];
    content.replaceChildren(...parts.filter((x): x is Node => x !== null));
    if (d && !opened) {
      opened = true;
      // Words kept from last time aren't left folded away.
      for (const note of content.querySelectorAll(".unsaved:not([hidden])")) {
        const fold = note.closest("details");
        if (fold) fold.open = true;
      }
    }
    setRiskSaving(risksSaving);
    updateNav();
  }

  draw();
  reload = () => void load();
  load();
  return el;
}

/** Settings is on screen again after the app drew: a sign-out or another account shows at once. */
export function settingsDrawn() {
  redrawPhone?.();
  redrawYourMacs?.();
  sharingDrawn();
}

/** Drop the cached screen (e.g. when navigating away). */
export function closeSettings() {
  cancelTry?.();
  cancelTry = null;
  stopMacs?.();
  stopMacs = null;
  redrawPhone = null;
  redrawYourMacs = null;
  stopRoomList?.();
  stopRoomList = null;
  requestedSection = null;
  revealSection = null;
  disposeAi?.();
  disposeAi = null;
  removeScrollListener?.();
  removeScrollListener = null;
  view = null;
  reload = null;
  bindSettingsDetails(null);
}
