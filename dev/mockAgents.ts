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

function fakeScreen(cook: string) {
  tick += 1;
  const work = Array.from({ length: 80 }, (_, i) => `  ⎿  step ${i + 1}: read src/file${i}.ts`);
  return {
    agent: cook,
    state: "busy",
    lines: [
      `⏺ ${cook} is working on the ticket`,
      ...work,
      ...typed.map((t) => `❯ ${t}`),
      "",
      `✳ Thinking… (${tick * 2}s · ↓ ${tick * 37} tokens)`,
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
      return (await realScreen()) ?? fakeScreen(a.cook);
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
