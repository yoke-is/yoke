// Each local project's latest bead list, whoever read it (the chat, a Board's poll): bd takes a
// second or more to list, so a Board opened later starts from it while bd answers again.
import type { Bead } from "./boardLogic";
import type { Project } from "./logic";

type Where = Pick<Project, "id" | "folder">;
const lists = new Map<string, Bead[]>();
// By folder too: the same project in another folder is another list.
const key = (p: Where) => `${p.id}\n${p.folder}`;

export const lastList = (p: Where): Bead[] | undefined => lists.get(key(p));
export const keepList = (p: Where, beads: Bead[]) => void lists.set(key(p), beads);
export const forgetList = (p: Where) => void lists.delete(key(p));
