// A stand-in PTY for the mock page: it echoes keystrokes like a shell's line editor and answers
// a few commands, so the terminal drawer can be driven in a headless browser without a shell.
// Everything typed is kept in `window.mockTerminal.writes`, so a check can see exactly what
// reached the "shell" (for example, that nothing pressed Enter).
import { emit } from "@tauri-apps/api/event";

interface Session {
  folder: string;
  line: string;
  cols: number;
  rows: number;
  open: boolean;
  /** Inside a bracketed paste: a newline is part of the line, not Enter. */
  pasting: boolean;
}

const sessions = new Map<number, Session>();
const log = { writes: [] as { id: number; data: string }[], opened: [] as { id: number; folder: string; cols: number; rows: number }[], resized: [] as { id: number; cols: number; rows: number }[], closed: [] as number[] };
(window as unknown as { mockTerminal: typeof log }).mockTerminal = log;
let next = 1;

const out = (id: number, data: string) => void emit("terminal://event", { kind: "output", id, data });
// Like zsh, it turns on bracketed paste at each prompt.
const prompt = (s: Session) => `\x1b[?2004h\x1b[1m${s.folder.split("/").pop() || "~"}\x1b[0m % `;

function run(id: number, s: Session, cmd: string): string {
  const c = cmd.trim();
  if (!c) return "";
  if (c === "pwd") return `${s.folder}\r\n`;
  if (c === "ls") return "AGENTS.md  README.md  package.json  src  src-tauri\r\n";
  if (c === "stty size") return `${s.rows} ${s.cols}\r\n`;
  if (c.includes("\n")) return c.split("\n").map((l) => run(id, s, l)).join("");
  if (c === "exit") {
    s.open = false;
    setTimeout(() => void emit("terminal://event", { kind: "exit", id, code: 0 }), 10);
    return "";
  }
  return `mock shell: ran ${c}\r\n`;
}

/** Fix with Claude in the shell's place: what Claude Code might say first. It only echoes. */
export function repairTerminal(cols: number, rows: number): number {
  const id = next++;
  const s: Session = { folder: "/repair", line: "", cols, rows, open: true, pasting: false };
  sessions.set(id, s);
  out(id, "\x1b[1mClaude Code\x1b[0m\r\n\r\n\x1b[2m●\x1b[0m I read the problem and ran Yoke's checks.\r\n\r\n  Your agents didn't start because the folder Yoke keeps them in can be\r\n  opened by other users of this Mac. Nothing is lost.\r\n\r\n  I can make it private again. Yoke will ask you first.\r\n\r\n> ");
  return id;
}

export function terminalMock(cmd: string, a: Record<string, unknown>): unknown {
  switch (cmd) {
    case "terminal_open": {
      const id = next++;
      const s: Session = { folder: String(a.folder || "/Users/me"), line: "", cols: Number(a.cols), rows: Number(a.rows), open: true, pasting: false };
      sessions.set(id, s);
      log.opened.push({ id, folder: s.folder, cols: s.cols, rows: s.rows });
      // Like a real shell, it prints before the drawer has the id back.
      out(id, `Last login: Sat Dec 12 09:41 on ttys004\r\n${prompt(s)}`);
      return id;
    }
    case "terminal_write": {
      const id = Number(a.id);
      const s = sessions.get(id);
      if (!s || !s.open) throw { kind: "terminal", message: "That terminal has closed." };
      const data = String(a.data);
      log.writes.push({ id, data });
      let echo = "";
      for (const part of data.split(/(\x1b\[20[01]~)/)) {
        if (part === "\x1b[200~" || part === "\x1b[201~") {
          s.pasting = part === "\x1b[200~";
          continue;
        }
        for (const ch of part) {
          if (ch === "\r" && s.pasting) {
            s.line += "\n";
            echo += "\r\n";
          } else if (ch === "\r") {
            echo += `\r\n${run(id, s, s.line)}`;
            s.line = "";
            if (s.open) echo += prompt(s);
          } else if (ch === "\x7f") {
            if (s.line) {
              s.line = s.line.slice(0, -1);
              echo += "\b \b";
            }
          } else if (ch >= " ") {
            s.line += ch;
            echo += ch;
          }
        }
      }
      if (echo) out(id, echo);
      return null;
    }
    case "terminal_resize": {
      const s = sessions.get(Number(a.id));
      if (s) [s.cols, s.rows] = [Number(a.cols), Number(a.rows)];
      log.resized.push({ id: Number(a.id), cols: Number(a.cols), rows: Number(a.rows) });
      return null;
    }
    case "terminal_close":
      sessions.delete(Number(a.id));
      log.closed.push(Number(a.id));
      return null;
  }
  throw new Error(`mock: no handler for ${cmd}`);
}
