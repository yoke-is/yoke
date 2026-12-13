import { describe, expect, it } from "vitest";
import { previewLines, redact, withoutStatusLine } from "./previewLogic";

describe("an agent's preview lines", () => {
  it("keeps the last three lines of work, without Claude Code's frame, prompt and footer", () => {
    const screen = [
      "⏺ Commit is in; roborev is reviewing it.",
      "",
      "  Peek own screen to see chrome shape",
      "  ⎿  $ kitchen peek panel",
      "",
      "· Thinking… (4m 41s · ↓ 22.2k tokens)",
      "",
      "─".repeat(110),
      "❯ ",
      "─".repeat(110),
      "  yoke/panel | eng | 8691af29",
      "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← 4 agents",
    ];
    expect(previewLines(screen)).toEqual(["Peek own screen to see chrome shape", "⎿ $ kitchen peek panel", "· Thinking… (4m 41s · ↓ 22.2k tokens)"]);
  });

  it("drops a boxed frame's edges and Codex's footer, and keeps a short screen whole", () => {
    expect(previewLines(["╭──────────╮", "│ Choreographing… │", "╰──────────╯", "› ", "  ⏎ send   ⌃J newline   82% context left"])).toEqual(["Choreographing…"]);
    expect(previewLines([])).toEqual([]);
    expect(previewLines(["", "  ", "────"])).toEqual([]);
    expect(previewLines(["⏺ Working", "────────────── drag ─", "❯ "])).toEqual(["⏺ Working"]);
  });

  it("drops the status lines, update notice and tips seen on real screens", () => {
    expect(
      previewLines([
        "⏺ Shipped it.",
        "✔ Update installed · Restart to update",
        "  ⎿  Tip: Run tasks in the cloud while you keep coding locally · clau.de/web",
        "  yoke | cooks 13/17 | unread 0",
        "  yoke/improver | eng | idle",
        "  yoke/rev | reviewer | paused",
        "✻ Cooked for 1m 9s · done 1:42 PM",
      ]),
    ).toEqual(["⏺ Shipped it.", "✻ Cooked for 1m 9s · done 1:42 PM"]);
    // A table row or a command's pipes are work, not a status line.
    expect(previewLines(["name | role | state"])).toEqual(["name | role | state"]);
    expect(previewLines(["⎿ $ roborev list --open | jq -r '.[]' | sort"])).toEqual(["⎿ $ roborev list --open | jq -r '.[]' | sort"]);
  });
});

describe("redacting a preview line", () => {
  it("hides key-shaped strings and assigned secrets", () => {
    const cases: [string, string][] = [
      ["export ANTHROPIC_API_KEY=sk-ant-api03-AbCdEf123456789", "export ANTHROPIC_API_KEY=•••"],
      ["curl -H 'Authorization: Bearer abc.def.ghi12345'", "curl -H 'Authorization: Bearer •••'"],
      ["token: hunter2", "token: •••"],
      ["password=\"correct horse\" next", "password=••• next"],
      ["gh auth with ghp_abcdefghijklmnopqrstuvwxyz0123", "gh auth with •••"],
      ["AWS AKIAABCDEFGHIJKLMNOP done", "AWS ••• done"],
      ["slack xoxb-1234567890-abcdef", "slack •••"],
      ["jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4", "jwt •••"],
      ["chat cht_01ABCDEF99 from user_7f3k2j9q", "chat ••• from •••"],
      ["blob 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "blob •••"],
      ["python3 digest.py zq4w5jlqhv5otts2hwi3m6bjju 2>&1", "python3 digest.py ••• 2>&1"],
    ];
    for (const [line, shown] of cases) expect(redact(line)).toBe(shown);
  });

  it("leaves ordinary work alone: paths, short hashes, bead ids, long plain words", () => {
    for (const line of [
      "⎿ Read src/components/agentsPanel.ts (240 lines)",
      "8815bfd Release checks: test that a DMG is refused (#94)",
      "yoke-131.2 in progress · author: DROdio",
      "Supercalifragilisticexpialidociousness_is_a_long_word",
      "internationalization localization2026 ConfigurationManager",
      "/Users/me/Plow/agents/yoke/yoke-131/src/previewLogic.test.ts",
    ]) expect(redact(line)).toBe(line);
  });

  it("redacts what previewLines returns", () => {
    expect(previewLines(["$ echo $TOKEN", "  ⎿ ghp_abcdefghijklmnopqrstuvwxyz0123"])).toEqual(["$ echo $TOKEN", "⎿ •••"]);
  });
});

describe("the live view's screen", () => {
  it("drops kitchen's tmux status line at the bottom, and the blank rows after the agent's own lines", () => {
    const tail = ["⏺ Done.", "", "──── app ─", "❯ "];
    expect(withoutStatusLine([...tail, "  yoke/app | eng | 424d9c61", ""])).toEqual(tail);
    expect(withoutStatusLine([...tail, "yoke/app | eng | idle"])).toEqual(tail);
    expect(withoutStatusLine(["⏺ Hi.", "yoke | cooks 13/17 | unread 0", "", ""])).toEqual(["⏺ Hi."]);
  });

  it("keeps a line like it anywhere but the bottom, and a screen without one whole", () => {
    const lines = ["yoke/app | eng | idle", "⏺ Working on it."];
    expect(withoutStatusLine(lines)).toEqual(lines);
    expect(withoutStatusLine(["one", "", "two"])).toEqual(["one", "", "two"]);
    expect(withoutStatusLine([])).toEqual([]);
  });
});
