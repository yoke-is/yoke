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
