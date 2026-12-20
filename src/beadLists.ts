// Each local project's latest bead list, whoever read it (the chat, a Board's poll): bd takes a
// second or more to list, so a Board opened later starts from it while bd answers again.
import type { Bead, BeadDetail } from "./boardLogic";
import type { Project } from "./logic";

type Where = Pick<Project, "id" | "folder">;
const lists = new Map<string, Bead[]>();
// By folder too: the same project in another folder is another list.
const key = (p: Where) => `${p.id}\n${p.folder}`;

export const lastList = (p: Where): Bead[] | undefined => lists.get(key(p));
export const keepList = (p: Where, beads: Bead[]) => void lists.set(key(p), beads);
export const forgetList = (p: Where) => {
  lists.delete(key(p));
  // A list bd can't confirm takes its tasks' copies with it.
  for (const k of [...details.keys()]) if (k.startsWith(`${key(p)}\n`)) details.delete(k);
};

// Each task's last good read, so a task opened again shows it while bd reads it once more.
const details = new Map<string, BeadDetail>();
const detailKey = (p: Where, bead: string) => `${key(p)}\n${bead}`;
export const lastDetail = (p: Where, bead: string): BeadDetail | undefined => details.get(detailKey(p, bead));
export const keepDetail = (p: Where, bead: string, d: BeadDetail) => void details.set(detailKey(p, bead), d);
export const forgetDetail = (p: Where, bead: string) => void details.delete(detailKey(p, bead));
