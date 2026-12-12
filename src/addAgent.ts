// Add agent's logic, without DOM: the aliases it suggests and the words for
// each state of the Plow chat list.

/** One Plow chat this Mac's agent line is in, as `list_plow_chats` names it. */
export interface PlowChat {
  uid: string;
  name: string;
  members: string[];
}

export type ChatList =
  | { state: "ready"; chats: PlowChat[] }
  | { state: "no_plow" }
  | { state: "signed_out"; detail: string };

/** The longest alias the app accepts. */
const MAX = 32;

/** "Grok 4 (beta)" → "grok-4-beta": lowercase letters, digits and dashes, or "agent". */
export function slugAlias(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX)
    .replace(/-+$/, "");
  return slug || "agent";
}

/** The alias for a chat named `name`, not one of `taken`: "grok", else "grok-2", "grok-3"… */
export function deriveAlias(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = slugAlias(name);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const end = `-${n}`;
    const alias = `${base.slice(0, MAX - end.length).replace(/-+$/, "")}${end}`;
    if (!used.has(alias)) return alias;
  }
}

/** The command that prints this Mac's chats with their IDs. */
export function listCommand(plowHome: string | null): string {
  const home = plowHome ? `PLOW_HOME=${/^[\w/.-]+$/.test(plowHome) ? plowHome : `'${plowHome.replace(/'/g, `'\\''`)}'`} ` : "";
  return `${home}plow chat list --pretty`;
}

/** One plain sentence for a list with nothing to pick, saying what to do next; null when there are chats. */
export function listProblem(list: ChatList | { state: "error"; message: string }): string | null {
  switch (list.state) {
    case "ready":
      return list.chats.length ? null : "Your Plow agent isn't in any chats yet: add it to a chat with the agent you want, such as Grok, then click Try again.";
    case "no_plow":
      return "Plow isn't installed on this Mac: install it, run plow setup in Terminal, then click Try again.";
    case "signed_out":
      return "Plow isn't signed in on this Mac: run plow setup in Terminal, or set Plow home in Settings to your agent's folder, then click Try again.";
    case "error":
      return `Yoke couldn't load your Plow chats (${list.message}): click Try again, or enter a chat ID manually.`;
  }
}
