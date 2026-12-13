import { describe, expect, it } from "vitest";
import { redact, statusLine, withoutStatusLine } from "./previewLogic";

describe("an agent's status line", () => {
  const claude = [
    "⏺ Commit is in; roborev is reviewing it.",
    "",
    "  ⎿  $ kitchen peek panel",
    "",
    "✻ Booping… (36m 3s · ↓ 56.6k tokens · esc to interrupt)",
    "",
    "─".repeat(110),
    "❯ ",
    "─".repeat(110),
    "  yoke/panel | eng | 8691af29",
    "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← 4 agents",
  ];

  it("is the spinner line that shows the agent working, without the interrupt hint", () => {
    expect(statusLine(claude)).toBe("✻ Booping… (36m 3s · ↓ 56.6k tokens)");
    expect(statusLine(["· Thinking… (4m 41s · ↓ 22.2k tokens · thought for 3s)"])).toBe("· Thinking… (4m 41s · ↓ 22.2k tokens · thought for 3s)");
    expect(statusLine(["* Booping... (36m 3s, 56.6k tokens)"])).toBe("* Booping... (36m 3s, 56.6k tokens)");
    // Codex's, with its own bullet and footer.
    expect(statusLine(["• Ran npx vitest", "", "◦ Working (6s • esc to interrupt)", "", "› ", "  ⏎ send   ⌃J newline   82% context left"])).toBe("◦ Working (6s)");
    expect(statusLine(["✶ Hatching… (esc to interrupt)"])).toBe("✶ Hatching…");
    expect(statusLine(["✻ Booping… (ctrl+c to interrupt)"])).toBe("✻ Booping…");
    expect(statusLine(["✻ Running 3 agents… (2m 5s)"])).toBe("✻ Running 3 agents… (2m 5s)");
    // Hyphens and apostrophes in the word, and several words when they end in "…".
    expect(statusLine(["✻ Razzle-dazzling… (3s)"])).toBe("✻ Razzle-dazzling… (3s)");
    expect(statusLine(["✻ Beboppin'… (3s)"])).toBe("✻ Beboppin'… (3s)");
    expect(statusLine(["✻ Compacting conversation… (1m 2s · esc to interrupt)"])).toBe("✻ Compacting conversation… (1m 2s)");
    // Claude Code's other key hints go too.
    expect(statusLine(["✻ Booping… (2m 1s · ↓ 3k tokens · esc to interrupt · ctrl+t to show todos)"])).toBe("✻ Booping… (2m 1s · ↓ 3k tokens)");
    expect(statusLine(["✻ Booping… (esc to interrupt · ctrl+b to run in background)"])).toBe("✻ Booping…");
  });

  it("is found wherever it sits, the lowest one winning", () => {
    expect(statusLine(["✳ Choreographing… (4s · ↓ 74 tokens)", "  ⎿  step 2: read src/file2.ts", "⏺ Next I'll run the tests."])).toBe("✳ Choreographing… (4s · ↓ 74 tokens)");
    expect(statusLine(["✻ Old… (1s)", "", "✳ New… (9s · ↓ 1 tokens)"])).toBe("✳ New… (9s · ↓ 1 tokens)");
  });

  it("is none when the agent isn't working: done, idle, waiting on a prompt, or plain work lines", () => {
    expect(statusLine(["⏺ Shipped it.", "✻ Cooked for 1m 9s · done 1:42 PM", "❯ "])).toBeNull();
    expect(statusLine([" Do you want to proceed?", " ❯ 1. Yes", "   2. No"])).toBeNull();
    expect(statusLine(["⏺ Bash(sleep 5)", "  ⎿  Running… (5s)", "• Ran tests (3 files)"])).toBeNull();
    expect(statusLine([])).toBeNull();
    // Bulleted prose with a time in brackets is not a spinner line, and doesn't hide one above it.
    expect(statusLine(["* Bump the timeout to 30s (default 10s)"])).toBeNull();
    expect(statusLine(["• Waited for build (took 5m)"])).toBeNull();
    expect(statusLine(["· Retry (default 10s)"])).toBeNull();
    expect(statusLine(["• Waited for the build (12s)"])).toBeNull();
    // One word of prose too: only a spinner's "…" word, or Codex's "Working", is a status.
    expect(statusLine(["* Retry (30s timeout)"])).toBeNull();
    expect(statusLine(["• Done (3s)"])).toBeNull();
    expect(statusLine(["* Working (30s timeout)"])).toBeNull();
    expect(statusLine(["· Working (5m max)"])).toBeNull();
    expect(statusLine(["• Working (30s timeout)"])).toBeNull();
    expect(statusLine(["* Waited… (esc key does nothing)"])).toBeNull();
    expect(statusLine(["✻ Booping… (12s · ↓ 1k tokens)", "* Bump the timeout to 30s (default 10s)"])).toBe("✻ Booping… (12s · ↓ 1k tokens)");
  });

  it("hides a secret on the line", () => {
    expect(statusLine(["✻ Booping… (2s · token=abc123secretvalue)"])).toBe("✻ Booping… (2s · token=•••)");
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

  it("redacts nothing else", () => {
    expect(redact("$ echo $TOKEN")).toBe("$ echo $TOKEN");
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
