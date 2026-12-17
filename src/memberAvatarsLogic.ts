// Who the project header shows as small round avatars: the room's admitted members.

export interface AvatarMember {
  id: string;
  name: string;
  /** Where their photo is, when they have one. */
  photo?: string | null;
  admitted: boolean;
}

/** At most this many circles; the rest are counted in one more, whose hover names them. */
export const AVATAR_MAX = 5;

/** One or two letters for a name: first and last word's initials, or the first letter alone. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const first = [...words[0]][0];
  const last = words.length > 1 ? [...words[words.length - 1]][0] : "";
  return (first + last).toUpperCase();
}

/** The admitted members to draw, and the names of any past `AVATAR_MAX` for the overflow circle. */
export function avatarRow(members: AvatarMember[]): { shown: AvatarMember[]; more: string[] } {
  const admitted = members.filter((m) => m.admitted);
  return { shown: admitted.slice(0, AVATAR_MAX), more: admitted.slice(AVATAR_MAX).map((m) => m.name) };
}
