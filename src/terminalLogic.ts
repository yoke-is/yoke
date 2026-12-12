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

/**
 * What "Run in terminal" puts at the prompt for a code block: the command only, never a key
 * that runs it. Lines shown with a `$ ` prompt are the commands (the rest is their output);
 * trailing newlines go; control characters go (an escape could end a bracketed paste early
 * and let a newline run what follows). A command of several lines is pasted only when the
 * shell takes a paste as one edit (bracketed paste); otherwise each line would run.
 */
export function pasteFor(block: string, bracketed: boolean): Paste {
  const lines = block.replace(/\r\n?/g, "\n").split("\n");
  const prompted = lines.filter((l) => /^\s*[$%] /.test(l));
  const picked = prompted.length ? prompted.map((l) => l.replace(/^\s*[$%] /, "")) : lines;
  const text = picked
    .join("\n")
    .replace(/\t/g, "  ")
    // C0 controls but newline, DEL, and C1 controls.
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+$/, "")
    .replace(/^\n+/, "");
  if (!text.trim()) return { ok: false, why: "There's no command in this block." };
  if (text.includes("\n") && !bracketed) return { ok: false, why: "Your shell would run each line at once. Copy it instead." };
  return { ok: true, text };
}
