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
