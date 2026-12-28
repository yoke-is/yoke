// What Project details says about moving a project to its project server.

import { spelled } from "./spelledName";

/** Where the project stands, as `server_move_state` gives it. */
export type ServerMove =
  | { state: "hidden" | "share_first" | "live_server_first" }
  /** `refused` is why it can't move all the same: another project here uses its bd. */
  | { state: "ready"; people: number; refused?: string }
  | { state: "unfinished"; people: number }
  /** Yoke can't tell whether it moved. */
  | { state: "unreadable"; why: string }
  | { state: "moved"; by: string; at: number };

/** What the row says, and its button when there is something to press; none when nothing shows. */
export function moveRow(m: ServerMove | undefined): { text: string; button?: string } | null {
  switch (m?.state) {
    case "share_first":
      return { text: "Its tasks and chat are on this Mac. To move it to a project server, share it first with Invite people." };
    case "live_server_first":
      return { text: "Its tasks and chat are on this Mac. To move it to a project server, move its sharing to the live server first, in Invite people." };
    case "ready":
      return { text: "Its tasks and chat are on this Mac.", button: "Move to a project server" };
    case "unfinished":
      return { text: "A move to the project server was started and isn't settled. Until it is, bd on this Mac may be read-only.", button: "Finish the move" };
    case "moved":
      return { text: `On its project server. ${spelled(m.by)} moved it on ${new Date(m.at).toLocaleDateString(undefined, { dateStyle: "medium" })}.` };
    case "unreadable":
      return { text: m.why };
    default:
      return null;
  }
}

/** What to say in place of the question when the project can't move, with nothing to agree to. */
export function moveRefusal(name: string, m: ServerMove): { title: string; detail: string } | null {
  return m.state === "ready" && m.refused ? { title: `${name} can't move to a project server yet`, detail: m.refused } : null;
}

/** What the person agrees to before the move, naming what can't be undone. */
export function moveQuestion(name: string, people: number): { title: string; detail: string[] } {
  const detail = [
    "This can't be undone. You also won't be able to stop sharing the project or remove it from Yoke.",
    "Its tasks, comments and memories go to the server now, with the pictures in those comments, and what's said in its chat goes there from now on. The server keeps them in plain text it can read, with every earlier version, and everyone you let in can read them. A private channel stays private there, and can never be opened to everyone again.",
    "bd on this Mac becomes a read-only copy, and the encrypted copy of the tasks that sharing kept is deleted. The project's code, files and chat so far stay on this Mac. Its Library, chat pictures and direct messages do too. Anyone who uses this Mac can read what stays here, even when you're signed out of Yoke.",
  ];
  if (people) detail.push(`${people === 1 ? "The person you let in stops" : `The ${people} people you let in stop`} seeing new tasks and chat in Yoke for Mac. They can open the project at app.yoke.is.`);
  return { title: `Move ${name} to its project server?`, detail };
}
