// The terminal drawer's decisions, apart from the DOM: where a new tab starts, what it is
// called, and what the composer's terminal icon does when clicked.
import { isRemote, type Project } from "./logic";

export interface TabInfo {
  project: string;
}

/** The folder a new tab starts in: the project's, when it is on this Mac. Empty means home. */
export function startFolder(p: Project): string {
  return isRemote(p.kitchen.host) ? "" : p.folder;
}

/** A tab's name: the project's, or "This Mac" for a project on another Mac (it starts at home). */
export function tabTitle(p: Project, tabs: TabInfo[]): string {
  const base = isRemote(p.kitchen.host) ? "This Mac" : p.name;
  const same = tabs.filter((t) => t.project === p.id).length;
  return same ? `${base} ${same + 1}` : base;
}

export type IconAction = { kind: "open-new" } | { kind: "show"; tab: number } | { kind: "hide" };

/**
 * The composer's terminal icon, clicked while project `p` is shown: hide the drawer when it is
 * open on one of p's tabs; otherwise show p's tab (the active one if it is p's, else p's last),
 * or open a first one.
 */
export function iconAction(open: boolean, tabs: TabInfo[], active: number, p: string): IconAction {
  if (open && tabs[active]?.project === p) return { kind: "hide" };
  if (tabs[active]?.project === p) return { kind: "show", tab: active };
  const last = tabs.map((t) => t.project).lastIndexOf(p);
  return last >= 0 ? { kind: "show", tab: last } : { kind: "open-new" };
}

/** A name that can go into a shell command as it is: no spaces, quotes or shell syntax, and not
 *  read as an option. */
const PLAIN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const PLAIN_HOST = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:@[A-Za-z0-9_][A-Za-z0-9._-]*)?$/;

/**
 * The command that shows a cook's own terminal (its tmux pane) in the person's shell, over ssh
 * for another Mac; null while the kitchen is unknown or when a name doesn't pass as plain text,
 * so nothing odd is ever pasted.
 */
export function attachCommand(p: Project, cook: string): string | null {
  // Until Yoke knows the kitchen, a bare attach could open another project's agent.
  if (!PLAIN.test(cook) || !PLAIN.test(p.kitchen.name)) return null;
  const attach = `kitchen attach --kitchen ${p.kitchen.name} -- ${cook}`;
  if (!isRemote(p.kitchen.host)) return attach;
  const host = p.kitchen.host.trim();
  return PLAIN_HOST.test(host) ? `ssh -t ${host} ${attach}` : null;
}

/** The tab to show after closing tab `closed`: its right-hand neighbour, else its left. */
export function afterClose(count: number, active: number, closed: number): number {
  const left = count - 1;
  if (left <= 0) return -1;
  if (closed < active) return active - 1;
  if (closed > active) return active;
  return Math.min(closed, left - 1);
}

/** The drawer's height, kept between the thread above it and the window's edge. */
export function clampHeight(px: number, windowHeight: number): number {
  const max = Math.max(160, windowHeight - 260);
  return Math.round(Math.min(max, Math.max(120, px)));
}

/** Fence languages whose blocks are commands to run; an unlabelled block may be one too. */
const SHELL = new Set(["", "sh", "bash", "zsh", "shell", "console", "terminal", "fish", "shellsession"]);

export function isCommandBlock(lang: string | undefined): boolean {
  return SHELL.has((lang ?? "").trim().toLowerCase());
}

export type Paste = { ok: true; text: string } | { ok: false; why: string };

/** A line that goes on to the next one: ends in `\` (as its very last character), a pipe,
 *  `&&` or `||`. */
const CONTINUES = /(\\|(\||&&)\s*)$/;

/** The command lines of a block: those after a prompt, with their continuation lines; every
 *  line when no line has one (then the block is the command). The prompt is `$ `, or zsh's
 *  `% ` at the start of a line in a block with no `$ ` (indented, `%` begins output such as
 *  curl's progress header). */
function commandLines(lines: string[]): string[] {
  const dollar = /^\s*\$ /;
  const prompt = lines.some((l) => dollar.test(l)) ? dollar : lines.some((l) => /^% /.test(l)) ? /^% / : null;
  if (!prompt) return lines;
  const out: string[] = [];
  let going = false;
  for (const l of lines) {
    if (prompt.test(l)) {
      out.push(l.replace(prompt, ""));
      going = CONTINUES.test(l);
    } else if (going) {
      out.push(l);
      going = CONTINUES.test(l);
    }
  }
  return out;
}

/**
 * What "Run in terminal" puts at the prompt for a code block: the command only, never a key
 * that runs it. Lines shown with a `$ ` prompt are the commands (the rest is their output).
 * Trailing newlines go, and so do control and invisible formatting characters (an escape
 * could end a bracketed paste early; a direction override could make it read differently
 * from what runs). Several lines, or a tab, are pasted only when the shell takes a paste as
 * one edit (bracketed paste); otherwise each line would run, or the tab would complete.
 */
export function pasteFor(block: string, bracketed: boolean): Paste {
  const lines = block.replace(/\r\n?/g, "\n").split("\n");
  const clean = commandLines(lines)
    .join("\n")
    // C0 controls but tab and newline, DEL, C1 controls, and format characters (bidi, zero-width).
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/gu, "");
  // The end first, so a one-line command with a trailing newline is seen as one line.
  const text = trimEnd(clean)
    .replace(/^\s*\n/, "")
    .replace(/^[ \t]+(?=[^\n]*$)/, "");
  return checked(text, bracketed);
}

/** Without trailing blanks, but keeping one space or tab that a backslash escapes (`a\ `). */
function trimEnd(t: string): string {
  const body = t.replace(/\s+$/, "");
  const tail = t.slice(body.length);
  const escaped = /^[ \t]/.test(tail) && /(^|[^\\])(\\\\)*\\$/.test(body);
  return escaped ? body + tail[0] : body;
}

function checked(text: string, bracketed: boolean): Paste {
  if (!text.trim()) return { ok: false, why: "There's no command in this block." };
  if (!bracketed && text.includes("\n")) return { ok: false, why: "Your shell would run each line at once. Copy it instead." };
  if (!bracketed && text.includes("\t")) return { ok: false, why: "Your shell would take the tab as completion. Copy it instead." };
  return { ok: true, text };
}
