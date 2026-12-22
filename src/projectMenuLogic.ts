// What the closed project dropdown says about the projects it hides: which need the person
// (a red light), and how much is new or mentions them there, so nothing to act on is out of sight.

export interface MenuProject {
  id: string;
  name: string;
  /** The project's status light, when it has one. */
  light?: { color: string; why: string } | null;
  unread: number;
  mentions: number;
}

export interface Hidden {
  /** Other projects whose light is red: the person must act there. */
  needYou: { id: string; name: string; why: string }[];
  unread: number;
  mentions: number;
}

/** What the projects other than `selected` hold that the person would otherwise not see. */
export function hiddenAttention(projects: MenuProject[], selected: string | null): Hidden {
  const others = projects.filter((p) => p.id !== selected);
  return {
    needYou: others.filter((p) => p.light?.color === "red").map((p) => ({ id: p.id, name: p.name, why: p.light!.why })),
    unread: others.reduce((n, p) => n + p.unread, 0),
    mentions: others.reduce((n, p) => n + p.mentions, 0),
  };
}

/** The closed dropdown's tooltip for what it hides, or "" when it hides nothing to act on. */
export function hiddenText(h: Hidden): string {
  return [
    ...h.needYou.map((p) => `${p.name} needs you: ${p.why}`),
    h.mentions ? `${h.mentions} ${h.mentions === 1 ? "message mentions" : "messages mention"} you in other projects` : "",
    h.unread ? `${h.unread} new in other projects' chats` : "",
  ].filter(Boolean).join(". ");
}

/** How many projects the menu lists before Browse all: the open one and the last opened. */
export const MENU_PROJECTS = 3;

/** The ids the menu lists, in order: the open project, the ones opened last, then every other
 *  that needs the person, which is never left behind Browse all. */
export function menuProjectIds(projects: MenuProject[], selected: string | null, recent: string[]): string[] {
  const here = new Set(projects.map((p) => p.id));
  const order = [selected, ...recent, ...projects.map((p) => p.id)].filter((id): id is string => id !== null && here.has(id));
  const shown = [...new Set(order)].slice(0, MENU_PROJECTS);
  return [...shown, ...projects.filter((p) => p.light?.color === "red" && !shown.includes(p.id)).map((p) => p.id)];
}

/** What the projects not in `shown` hold, for Browse all to say. */
export function unlistedAttention(projects: MenuProject[], shown: string[]): Hidden {
  return hiddenAttention(projects.filter((p) => !shown.includes(p.id)), null);
}

const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Whether every word of `query` is in the project's name or subtitle, ignoring case and accents. */
export function matchesProject(p: { name: string; subtitle?: string }, query: string): boolean {
  const text = plain(`${p.name} ${p.subtitle ?? ""}`);
  return plain(query).split(/\s+/).every((word) => text.includes(word));
}
