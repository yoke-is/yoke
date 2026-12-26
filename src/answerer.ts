// answererLogic.ts, asked with the projects Yoke has now.
import { answererApart, leadNames } from "./answererLogic";
import { state } from "./app";
import type { Turn } from "./thread";

/** Names who answers a turn of project `here`'s chat. */
export const answererIn = (here: string) => (t: Turn): string => answererApart(t, here, state.projects);

/** The names a turn's lead may have signed an answer with. */
export const leadNamesIn = (here: string) => (t: Turn): string[] => leadNames(t, here, state.projects);
