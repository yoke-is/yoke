// What a row says for a project that moved to its project server and is closed to whoever is
// signed in here. It never names the project: someone not let in shouldn't learn it from this Mac.

export type ClosedWhy = "signed_out" | "not_a_member" | "not_confirmed" | "record_unreadable";

export interface ClosedProject {
  id: string;
  why: ClosedWhy;
  /** Unsent pieces this Mac keeps for it, until Yoke quits. */
  unsent: number;
}

export const CLOSED_TITLE = "A project closed to you";

/** Why it is closed, and what opens it again, in plain words. */
export function closedWhy(c: ClosedProject): string {
  switch (c.why) {
    case "signed_out":
      return "Sign in with an account in this project to open it.";
    case "not_a_member":
      return "The account you're signed in with isn't in this project. Sign in with one that is, or ask to be invited.";
    case "not_confirmed":
      return "Checking that your account is in this project. Yoke keeps checking while this Mac is online.";
    case "record_unreadable":
      return `Yoke can't read project-server/${c.id}.json in its data folder, so it can't tell where this project is kept. Restore that file from a backup to open it.`;
  }
}

/** What becomes of what was being written there, when there is any. */
export function closedUnsent(c: ClosedProject): string | null {
  if (!c.unsent) return null;
  return c.unsent === 1
    ? "Something you hadn't sent there is kept on this Mac until Yoke quits, and comes back when you can open the project."
    : `${c.unsent} things you hadn't sent there are kept on this Mac until Yoke quits, and come back when you can open the project.`;
}
