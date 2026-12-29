import { vi } from "vitest";
import { boardView } from "./board";
import type { Bead } from "./boardLogic";
import type { Project } from "./logic";
import type { TextBox } from "./voice/textBox";

// A guest room renders the host snapshot without a local folder.
export const room: Project = { id: "r1", name: "Shared project", folder: "", kitchen: { host: "the owner's Mac", name: "kitchen" } };
export const beads = [{ id: "demo-1", title: "Make the button blue", description: "Brand blue.", status: "open", issue_type: "task", priority: 1, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }];

// A project on this Mac, with a folder, so boardView draws its lanes from the beads `call` returns.
// `room` has no folder, so a host board drawn from it shows "This project has no folder yet." instead.
const proj: Project = { id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
export { proj as hostProject };
export const hostTask = { ...beads[0], id: "yoke-5si.6", title: "Card panel", status: "open" };
export const hostBoard = (status = "open", over: Partial<Bead> = {}, others: Bead[] = []) => {
  const bead = { ...hostTask, status, ...over };
  const comments: { author: string; text: string; created_at: null }[] = [];
  const writes: unknown[] = [];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [{ ...bead }, ...others.map((o) => ({ ...o }))];
    if (cmd === "bead_show") {
      const other = others.find((o) => o.id === args!.bead);
      return other ? { bead: { ...other }, comments: [] } : { bead: { ...bead }, comments: [...comments] };
    }
    if (cmd === "bead_write") {
      const w = args!.write as { kind: string; title?: string; text?: string; status?: string };
      writes.push(w);
      if (w.kind === "title") bead.title = w.title!;
      if (w.kind === "status") bead.status = w.status!;
      if (w.kind === "comment") comments.push({ author: "DROdio", text: w.text!, created_at: null });
      return "DROdio";
    }
    throw new Error(cmd);
  });
  const tell = vi.fn(async (_text: string) => true);
  // What the card's discussion posts to the project chat.
  const discuss = vi.fn(async (_id: string, _words: string, _epic: boolean): Promise<string | null> => null);
  const el = boardView(proj, call as never, false, tell, undefined, { mentions: () => [], show: () => {}, discussion: () => [], discuss });
  document.body.append(el);
  return { el, call, tell, writes, bead, comments, discuss };
};
export const hostCard = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-bead="yoke-5si.6"]')!;
export const hostDrawer = (el: HTMLElement) => el.querySelector<HTMLElement>(".drawer");

/** The open card's message box, null when the card has none. */
export const cardBox = (el: ParentNode) => el.querySelector<TextBox>(".drawer .task-compose .vc-text");
export const cardSend = (el: ParentNode) => el.querySelector<HTMLButtonElement>(".drawer .task-compose .vc-send")!;
export const typeInCard = (el: ParentNode, words: string) => {
  const box = cardBox(el)!;
  box.value = words;
  box.dispatchEvent(new Event("input"));
};
