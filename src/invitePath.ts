/** Read either invite path. Its project and role are display hints. */
export function parseInvitePath(path: string): { room: string; project?: string; role?: string } | undefined {
  const match = /^\/join\/(?:([a-zA-Z0-9%-]{1,480})\/(owner|lead|editor|collaborator|viewer)\/)?([0-9a-fA-F]{32})\/?$/.exec(path);
  if (!match || match[0] !== path) return;
  const [, slug, role, room] = match;
  if (!slug) return { room };
  try {
    const decoded = decodeURIComponent(slug);
    if (!/[^\p{Alphabetic}\p{Number}-]/u.test(decoded)) {
      return { room, project: decoded.replace(/-+/g, " ").trim(), role: role === "editor" ? "collaborator" : role };
    }
  } catch {
    // Invalid UTF-8 in the project slug makes the path invalid.
  }
}

export function inviteRoom(path: string): string | undefined {
  return parseInvitePath(path)?.room;
}

/** A whole invite link: its path's room and hints, and which kind of link it is. A reusable
 *  secret link carries the room key in its fragment (`k=`); a single-use invite carries none,
 *  only a one-time token (`w=`), so a link without `k=` is single-use. */
export type InviteLink = { room: string; project?: string; role?: string; kind: "reusable" | "single-use" };

/** Read an invite link as opened (`https://…/join/…`, `yoke://join/…` or a bare path). */
export function parseInviteLink(link: string): InviteLink | undefined {
  const trimmed = link.trim();
  const at = trimmed.indexOf("#");
  const head = at < 0 ? trimmed : trimmed.slice(0, at);
  const fragment = at < 0 ? "" : trimmed.slice(at + 1);
  const path = head.replace(/^yoke:\/\//, "/").replace(/^https?:\/\/[^/]+/, "");
  const parsed = parseInvitePath(path.replace(/\/+$/, ""));
  if (!parsed) return;
  return { ...parsed, kind: new URLSearchParams(fragment).has("k") ? "reusable" : "single-use" };
}
