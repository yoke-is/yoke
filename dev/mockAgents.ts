// Mocked agent commands for dev/mock.html: display names (localStorage), a
// brief, and a screen that changes on every peek. `?live=real` shows
// `dev/peek.local.json` instead (a real `yoke-live peek … --json`, not in git),
// re-read on every peek; `?live=open:<cook>` opens that cook's live view.

const params = new URLSearchParams(location.search);
const NAMES = "yoke-mock-agent-names";
const names = (): Record<string, Record<string, string>> => JSON.parse(localStorage.getItem(NAMES) ?? "{}");
let tick = 0;
const typed: string[] = [];
let pressFailed = false;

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
      return ["⏺ Filed yoke-7k2.6 and asked app to pick it up after the board work.", "", "✻ Cooked for 42s · done 1:42 PM"];
    case "mock":
      return [
        "• Ran npx vitest run src/components/boardView.test.ts src/boardLogic.test.ts src/components/agentsPanel.test.ts --reporter=verbose --bail=1",
        `  └ ${tick % 2 ? "✓ 41 passed" : "running 41 tests"} in src/components/boardView.test.ts and two more files, 1.8 s of 2.4 s spent collecting`,
        "",
        `◦ Working ${spin}`,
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
        // app's and ops's tickets start with their bead (the task pill); mock's doesn't, so its pill is the bead claimed under its name.
        tickets: { "424d9c61": "yoke-7k2.4: Detect when speech starts and stops", a0ec9e61: "Write the mock data for the board", b17c0d2e: "yoke-7k2.5: Ask for microphone access on first use" },
        last_reports: { app: "Fixed the login page and added a test", reviewer: "Chunk 1 has no Critical or Important findings" },
      };
    case "agent_paste_image":
      return `/var/folders/mock/T/yoke-paste-01MOCK.${a.ext}`;
    case "agent_peek":
      return (await realScreen()) ?? fakeScreen(a.cook, String(a.full) === "true");
    case "agent_type":
      if (!a.text.trim()) throw { kind: "invalid", message: "Nothing to type." };
      typed.push(a.text.trim());
      if (a.text.includes("TIMEOUTPRESS")) return { sent: false, detail: "timed out: kitchen press", kind: "timeout" };
      // FAILPRESS: the Enter after typing can't reach the host (Press Enter offered);
      // REFUSEPRESS: kitchen refuses it (final, like real kitchen's --expect).
      if (a.text.includes("REFUSEPRESS")) return { sent: false, detail: "command failed: kitchen press: expected text not found", kind: "failed" };
      return a.text.includes("FAILPRESS") ? { sent: false, detail: "can't reach imac: ssh: connection closed", kind: "unreachable" } : { sent: true, detail: null, kind: null };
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
    default:
      throw { kind: "failed", message: `mock: no handler for ${cmd}` };
  }
}
