// Mocked agent commands for dev/mock.html: display names (localStorage), a
// brief, and a screen that changes on every peek. `?live=real` shows
// `dev/peek.local.json` instead (a real `yoke-live peek … --json`, not in git),
// re-read on every peek; `?live=open:<cook>` opens that cook's live view.
// Instructions: the default and each agent's own (localStorage); `?instructions=old` is a kitchen
// that predates per-agent instructions, where only agents Yoke added can change theirs.

import type { Level } from "../src/agentAutonomyLogic";

const params = new URLSearchParams(location.search);
// app's and ops's tickets start with their bead (the task pill); mock's doesn't, so its pill is the bead claimed under its name.
export const MOCK_TICKETS: Record<string, string> = { "424d9c61": "yoke-7k2.4: Detect when speech starts and stops", a0ec9e61: "Write the mock data for the board", b17c0d2e: "yoke-7k2.5: Ask for microphone access on first use" };
const NAMES = "yoke-mock-agent-names";
const names = (): Record<string, Record<string, string>> => JSON.parse(localStorage.getItem(NAMES) ?? "{}");
export const mockAgentAliases = names;
const mockBackends = new Map<string, string>();
type AutonomySetting = { level?: string; approves?: { id: string; name: string }[] };
/** `agent_autonomy*`: each agent's changes, oldest first. */
const mockAutonomy: Record<string, { before: AutonomySetting; after: AutonomySetting }[]> = {};
/** The level an agent without its own follows: the one saved in the mock's Settings, YOLO only when picked. */
const followed = (): Level => {
  const saved = JSON.parse(localStorage.getItem("yoke-mock-risk-levels") ?? "null") as { autonomy?: Level } | null;
  return saved?.autonomy ?? "teammate";
};
/** Each agent's level for its row, as `agent_autonomy::stamp` adds it. */
export const rowAutonomy = (project: string, cook: string): { level: Level; inherited: boolean } => {
  const own = mockAutonomy[`${project}:${cook}`]?.at(-1)?.after.level as Level | undefined;
  return { level: own ?? followed(), inherited: !own };
};
let pictureReads = 0;
const MINUTE = 60_000;
const openedAt = Date.now();
const mockPictures = (read: number) => [
  { project: "01SEEDLOCAL", agent: "app", at: read === 1 ? openedAt - 4 * MINUTE : Date.now(), words: read === 1 ? "Settings, first layout" : `Settings, layout ${read}`, hue: 210 + read },
  { project: "01SEEDLOCAL", agent: "mock", at: openedAt - 26 * MINUTE, words: "Empty Board with its first-task hint", hue: 30 },
];

/** A made-up product screen in `hue`, titled `words`. */
function pictureOf(words: string, hue: number): string {
  const c = document.createElement("canvas");
  c.width = 960; c.height = 600;
  const g = c.getContext("2d")!;
  const box = (fill: string, x: number, y: number, w: number, high: number) => { g.fillStyle = fill; g.fillRect(x, y, w, high); };
  box(`hsl(${hue} 30% 96%)`, 0, 0, 960, 600);
  box(`hsl(${hue} 35% 30%)`, 0, 0, 200, 600);
  for (let i = 0; i < 5; i++) box(`hsl(${hue} 30% ${i === 1 ? 60 : 42}%)`, 24, 90 + i * 44, 150, 22);
  for (let i = 0; i < 4; i++) box("#fff", 240 + (i % 2) * 350, 120 + Math.floor(i / 2) * 220, 320, 190);
  g.fillStyle = `hsl(${hue} 40% 20%)`;
  g.font = "600 34px -apple-system, sans-serif";
  g.fillText(words, 240, 74);
  return c.toDataURL("image/jpeg", 0.7);
}

export function registerMockAgent(project: string, name: string, backend: string) {
  mockBackends.set(JSON.stringify([project, name]), backend);
}
let tick = 0;
const typed: string[] = [];
let pressFailed = false;

const DEFAULT_KEY = "yoke-mock-default-instructions";
const OWN_KEY = "yoke-mock-agent-instructions";
const SEED = `Implement and research. Read the named spec section and Done-when clause, then
choose the implementation. Do not expand a chunk with a writing-plans skill.
A bugfix gets a regression test red on the unfixed behavior; other tests go where
they add value. Comments explain code, never the ticket or spec that requested it.
`;
export const defaultInstructions = () => localStorage.getItem(DEFAULT_KEY) ?? SEED;
export function setDefaultInstructions(text: string) {
  if (!text.trim()) throw { kind: "invalid", message: "Write some instructions first: an agent can't start with none." };
  localStorage.setItem(DEFAULT_KEY, text.trimEnd() + "\n");
}
// The weekly scan's recommended updates: two to the default, one to a repo's AGENTS.md.
type MockUpdate = { id: string; scan: string; target: string; replace: string | null; text: string; why: string; source: string; state: "pending" | "accepted" | "skipped"; before?: string };
const UPDATES_KEY = "yoke-mock-instruction-updates";
const mockUpdates = (): MockUpdate[] =>
  JSON.parse(localStorage.getItem(UPDATES_KEY) ?? "null") ?? [
    { id: "2026-12-14#1", scan: "2026-12-14", target: "Instructions for new agents", replace: null, text: "If the repo's AGENTS.md or CLAUDE.md names a command or path that doesn't work, fix that line in your change and say so in your report.", why: "Agents follow stale commands and never repair the file themselves.", source: "https://arxiv.org/abs/2611.09802", state: "pending" },
    { id: "2026-12-14#2", scan: "2026-12-14", target: "~/code/yoke/AGENTS.md", replace: "CI wins and this file gets fixed.", text: "CI wins and this file gets fixed. A PR that changes a command named here updates this file in the same PR.", why: "Stale lines are worse than none because agents trust them.", source: "https://addyosmani.com/agents/15-agents-md/", state: "pending" },
    { id: "2026-12-14#3", scan: "2026-12-14", target: "Instructions for new agents", replace: null, text: "Don't generate or expand an AGENTS.md from a repo scan.", why: "Generated context files cost more and helped no task.", source: "https://arxiv.org/abs/2602.11988", state: "pending" },
  ];
export const instructionUpdates = {
  list: () => mockUpdates().map(({ before: _, ...u }) => u),
  act(cmd: string, id: string) {
    const all = mockUpdates();
    const u = all.find((x) => x.id === id);
    if (!u) throw { kind: "invalid", message: "That update isn't in Yoke's list anymore." };
    const onDefault = u.target === "Instructions for new agents";
    if (cmd === "instruction_update_undo") {
      if (u.state === "accepted" && onDefault && u.before !== undefined) setDefaultInstructions(u.before);
      u.state = "pending";
    } else if (u.state !== "pending") {
      throw { kind: "invalid", message: "You already decided on that update. Undo it first to change your mind." };
    } else if (cmd === "instruction_update_skip") {
      u.state = "skipped";
    } else {
      if (onDefault) {
        u.before = defaultInstructions();
        setDefaultInstructions(`${u.before.trimEnd()}\n\n${u.text}`);
      }
      u.state = "accepted";
    }
    localStorage.setItem(UPDATES_KEY, JSON.stringify(all));
    return this.list();
  },
};
// `app` starts with a long text of its own, so the dialog shows one that scrolls.
const own = (): Record<string, string> =>
  JSON.parse(localStorage.getItem(OWN_KEY) ?? "null") ?? {
    app: Array.from({ length: 30 }, (_, i) => `${i + 1}. Run npm test and cargo test before reporting; paste the output.`).join("\n") + "\n",
  };
const saveOwn = (o: Record<string, string>) => localStorage.setItem(OWN_KEY, JSON.stringify(o));
// The mock's Codex agents: `mock`, and any added as codex-N.
const applies = (cook: string, project: string) =>
  mockBackends.get(JSON.stringify([project, cook])) === "codex" || cook === "mock" || cook.startsWith("codex") ? "Applies when the agent is added again: Codex keeps the instructions it started with." : "Applies when the agent next starts.";
const OLD = "This agent's kitchen can't change an agent's instructions after it starts. Update kitchen, or add the agent again from Yoke.";
const locked = (cook: string) => params.get("instructions") === "old" && (cook === "app" || cook === "mock" || cook === "reviewer");

async function realScreen(): Promise<unknown | null> {
  if (params.get("live") !== "real") return null;
  const r = await fetch(`/dev/peek.local.json?t=${Date.now()}`).catch(() => null);
  return r && r.ok && (r.headers.get("content-type") ?? "").includes("json") ? r.json() : null;
}

/** The end of each mock agent's screen: idle, busy, blocked, Codex's footer and a long line. */
function screenTail(cook: string): string[] {
  const spin = `(${tick * 2}s · ↓ ${tick * 37} tokens)`;
  switch (cook) {
    case "sous":
      if (conciergeAtPrompt() && params.get("prompt") !== "offer") {
        const q = promptChanged ? NEXT : PROMPT;
        return ["", ...q.subject.split("\n").map((l) => ` ${l}`), ...q.options.map((o, i) => ` ${i ? " " : "❯"} ${i + 1}. ${o}`)];
      }
      return ["⏺ Filed yoke-7k2.6 and asked app to pick it up after the board work.", "", "✻ Cooked for 42s · done 1:42 PM"];
    case "mock":
      return [
        "• Ran npx vitest run src/components/boardView.test.ts src/boardLogic.test.ts src/components/agentsPanel.test.ts --reporter=verbose --bail=1",
        `  └ ${tick % 2 ? "✓ 41 passed" : "running 41 tests"} in src/components/boardView.test.ts and two more files, 1.8 s of 2.4 s spent collecting`,
        "",
        `◦ Working (${tick * 2}s • esc to interrupt)`,
        "",
        "› ",
        "  ⏎ send   ⌃J newline   ⌃T transcript   82% context left",
      ];
    case "ops":
      return [
        "⏺ Bash(curl -H 'Authorization: Bearer mock-not-a-real-token-0123456789' https://api.example.com/health)",
        "",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No, and tell Claude what to do differently (esc)",
      ];
    case "guest":
      return ["⏺ Done with the ticket; the report is in.", "", "✻ Baked for 3m 2s · done 12:58 PM"];
    case "reviewer":
      return ["⏺ Chunk 1 has no Critical or Important findings.", "  Two Lows, both closed with a reason.", "", "✻ Brewed for 1m 9s · done 1:31 PM"];
    default:
      return [`  ⎿  step ${tick}: read src/file${tick % 9}.ts`, "", `✳ Choreographing… ${spin}`];
  }
}

function fakeScreen(cook: string, full: boolean) {
  tick += 1;
  // The live view reads the whole scrollback; the rows' previews read only the screen.
  const work = full ? Array.from({ length: 80 }, (_, i) => `  ⎿  step ${i + 1}: read src/file${i}.ts`) : [];
  return {
    agent: cook,
    state: "busy",
    lines: [
      `⏺ ${cook} is working on the ticket`,
      ...work,
      ...typed.map((t) => `❯ ${t}`),
      ...screenTail(cook),
      "",
      `──────────── ${cook} ─`,
      "❯ ",
      `  yoke/${cook} | eng | 424d9c61`,
    ],
  };
}

/** `?prompt=1`: the Concierge sits at a permission prompt until it is answered. `?prompt=cut`:
 *  the prompt's first lines are off its screen, so it has no options. `?prompt=multi`: a
 *  multi-select question, which has no options either. `?prompt=lead`: a blocked agent's prompt the
 *  lead has, never shown; `?prompt=escalated`: the same one, which the lead passed to the person. `?prompt=offer`: Claude Code's optional
 *  "Teach auto mode" tip, as `agent_prompts` reads it off the screen (asks.rs TEACH_AUTO_MODE).
 *  `window.__promptLeaves()` takes the prompt off the screen with nothing pressed from Yoke, as
 *  an answer in the terminal does. */
let promptAnswered = false;
/** `window.__promptChanges()` puts another permission prompt in its place, as the agent's next tool call does. */
let promptChanged = false;
(window as unknown as { __promptChanges: () => void }).__promptChanges = () => {
  promptChanged = true;
};
export const conciergeAtPrompt = () => params.has("prompt") && !promptAnswered;
(window as unknown as { __promptLeaves: () => void }).__promptLeaves = () => {
  promptAnswered = true;
};
/** The option numbers pressed, for a check to read. */
(window as unknown as { __pressed: number[] }).__pressed = [];
const OFFER = {
  question: "Auto mode works better when it knows your environment. Takes about a minute.",
  subject: "Teach auto mode about your environment?\nAuto mode works better when it knows your environment. Takes about a minute.",
  options: ["Yes", "Not now", "Don't show again"],
  optional: true,
};
const PROMPT = {
  agent: "sous",
  question: "Do you want to proceed?",
  subject: "Bash command\ngit push origin concierge-asks\nPush the branch for review\nDo you want to proceed?",
  options: ["Yes", "Yes, and don't ask again for git push commands in this project", "No, and tell Claude what to do differently (esc)"],
};

const NEXT = { ...PROMPT, id: "pmock-next", question: "Do you want to make this edit?", subject: "Edit file\nsrc/login.ts\nDo you want to make this edit?", options: ["Yes", "No"] };

const MULTI = { question: "Which colours do you like?", subject: "Ask · Colours", options: undefined, multi_select: true };

/** Settings' "Count agent sessions on this Mac" switch: on unless set to "off". */
export const AGENT_SESSIONS_KEY = "yoke-mock-agent-sessions";

export async function agentMock(cmd: string, a: Record<string, string>): Promise<unknown> {
  switch (cmd) {
    case "agent_aliases":
      return { projects: names() };
    case "set_agent_alias": {
      const all = names();
      const p = (all[a.id] ??= {});
      if (a.alias.trim() && a.alias.trim() !== a.cook) p[a.cook] = a.alias.trim();
      else delete p[a.cook];
      localStorage.setItem(NAMES, JSON.stringify(all));
      return { projects: all };
    }
    case "agent_brief":
      return {
        tickets: MOCK_TICKETS,
        last_reports: { app: "Fixed the login page and added a test", reviewer: "Chunk 1 has no Critical or Important findings" },
      };
    case "agent_instructions": {
      // An older kitchen can't say what an agent it hired with a role started with.
      const text = locked(a.cook) ? undefined : own()[a.cook];
      return { text: text ?? defaultInstructions(), own: text !== undefined, applies: applies(a.cook, a.id), locked: locked(a.cook) ? OLD : null };
    }
    case "agent_instructions_set":
    case "agent_instructions_reset": {
      if (locked(a.cook)) throw { kind: "invalid", message: OLD };
      const text = cmd === "agent_instructions_reset" ? defaultInstructions() : a.text;
      if (!text.trim()) throw { kind: "invalid", message: "Write some instructions first: an agent can't start with none." };
      const o = own();
      o[a.cook] = text.trimEnd() + "\n";
      saveOwn(o);
      return null;
    }
    // An agent's own autonomy, as agent_autonomy.rs keeps it: nothing of its own follows
    // Settings, and its own YOLO needs the owner's tick.
    case "agent_autonomy":
    case "agent_autonomy_set":
    case "agent_autonomy_undo": {
      const key = `${a.id}:${a.cook}`;
      // Its args aren't all strings: the setting, the tick and the count of changes seen.
      const x = a as unknown as { setting: AutonomySetting; responsible: boolean; expect: number };
      const log = (mockAutonomy[key] ??= []);
      const now = (): AutonomySetting => log[log.length - 1]?.after ?? {};
      if (cmd !== "agent_autonomy" && x.expect !== log.length) throw { kind: "refused", message: "This agent's autonomy changed since you opened it. Its current setting is shown now." };
      if (cmd === "agent_autonomy_set") {
        if (x.setting.level === "yolo" && now().level !== "yolo" && !x.responsible) throw { kind: "invalid", message: "At YOLO this agent runs other people's requests without asking you, and you stay responsible for what it runs. Tick that you understand to turn it on." };
        log.push({ before: now(), after: x.setting });
      }
      if (cmd === "agent_autonomy_undo") {
        const last = log[log.length - 1];
        if (!last) throw { kind: "refused", message: "There's no change to undo" };
        if (last.before.level === "yolo" && last.after.level !== "yolo") throw { kind: "invalid", message: "Undo can't turn YOLO back on. Pick YOLO and tick that you stay responsible to turn it on again." };
        log.push({ before: now(), after: last.before });
      }
      const s = now();
      return { level: s.level ?? followed(), chosen: s.level ?? null, follows: followed(), approves: s.approves ?? [], version: log.length };
    }
    case "agent_attach_command":
      return `/Users/me/.local/bin/kitchen attach --kitchen yoke -- ${a.cook}`;
    case "agent_paste_image":
      return `/var/folders/mock/T/yoke-paste-01MOCK.${a.ext}`;
    case "agent_peek":
      return (await realScreen()) ?? fakeScreen(a.cook, String(a.full) === "true");
    case "progress_pictures": case "room_pictures": {
      if (!params.has("pictures")) return [];
      if (a.id === "01SEEDLOCAL") pictureReads++;
      const have = (a as unknown as { have: Record<string, string> }).have;
      // The first agent saves another picture before each later read, as one at work does.
      return mockPictures(pictureReads).filter((x) => x.project === a.id).map(({ agent, at, words, hue }) => {
        const stamp = `${Math.floor(at / 1000)}-${hue}`;
        return { agent, stamp, at, new: have[agent] === stamp ? null : { words, image: pictureOf(words, hue) } };
      });
    }
    case "agent_type":
      if (!a.text.trim()) throw { kind: "invalid", message: "Nothing to type." };
      typed.push(a.text.trim());
      if (a.text.includes("TIMEOUTPRESS")) return { sent: false, detail: "timed out: kitchen press", kind: "timeout" };
      // FAILPRESS: the Enter after typing can't reach the host (Press Enter offered);
      // REFUSEPRESS: kitchen refuses it (final, like real kitchen's --expect).
      if (a.text.includes("REFUSEPRESS")) return { sent: false, detail: "command failed: kitchen press: expected text not found", kind: "failed" };
      return a.text.includes("FAILPRESS") ? { sent: false, detail: "can't reach imac: ssh: connection closed", kind: "unreachable" } : { sent: true, detail: null, kind: null };
    case "agent_prompts": {
      const cooks = a.cooks as unknown as string[];
      const routed = params.get("prompt");
      if (routed === "lead" || routed === "escalated") {
        const route = routed === "lead" ? { at: "lead" } : { at: "escalated", doing: "Buy the domain garden.example for the new site.", why: "It costs $12 a year.", recommendation: "Say yes: you asked for this name on Monday." };
        return { prompts: promptAnswered || !cooks.length ? [] : [{ ...PROMPT, agent: cooks.find((c) => c !== "sous") ?? cooks[0], id: "pmock1", project: a.id, route }], unread: [] };
      }
      const second = params.get("prompt") === "two" && cooks.includes("ops") ? [{ ...PROMPT, agent: "ops", id: "pmock2", project: a.id, subject: "Bash command\nnpm test\nRun the tests\nDo you want to proceed?" }] : [];
      if (promptChanged && conciergeAtPrompt() && cooks.includes("sous")) return { prompts: [{ ...NEXT, project: a.id }, ...second], unread: [] };
      return { prompts: [...(conciergeAtPrompt() && cooks.includes("sous") ? [{ ...PROMPT, id: "pmock1", project: a.id, ...(params.get("prompt") === "cut" ? { options: undefined } : {}), ...(params.get("prompt") === "multi" ? MULTI : {}), ...(params.get("prompt") === "offer" ? OFFER : {}) }] : []), ...second], unread: [] };
    }
    case "agent_answer":
      if (!conciergeAtPrompt() || a.ask !== (promptChanged ? NEXT.id : "pmock1")) return "gone";
      (window as unknown as { __pressed: number[] }).__pressed.push(Number(a.option));
      promptAnswered = true;
      return "pressed";
    case "agent_press":
      // `?pressfail=timeout|unreachable|failed` (anything else: unreachable): the first
      // Press Enter of the page fails that way; later ones work.
      if (params.has("pressfail") && !pressFailed) {
        pressFailed = true;
        const asked = params.get("pressfail");
        const kind = asked === "timeout" || asked === "failed" ? asked : "unreachable";
        throw { kind, message: kind === "timeout" ? "timed out: kitchen press" : kind === "failed" ? "command failed: kitchen press: expected text not found" : "can't reach imac: ssh: connect timed out" };
      }
      // A line no longer on screen is refused, as kitchen's --expect does.
      if (!a.text.trim() || a.text.includes("GONE")) throw { kind: "failed", message: "command failed: kitchen press: expected text not found" };
      return null;
    case "agent_sessions": {
      if (localStorage.getItem(AGENT_SESSIONS_KEY) === "off") return null;
      // A few sessions a day over the last months, from a fixed pattern so shots repeat.
      const out: [string, number][] = [];
      for (let back = 0; back < 120; back++) {
        const runs = [3, 0, 1, 5, 2, 0, 4][back % 7] * (back % 11 === 0 ? 0 : 1);
        for (let i = 0; i < runs; i++) out.push([new Date(Date.now() - back * 86_400_000 - i * 3_600_000).toISOString(), 10 + i]);
      }
      return out;
    }
    default:
      throw { kind: "failed", message: `mock: no handler for ${cmd}` };
  }
}
