/** Read the room ID from either invite path. The relay also runs this in its inline join page. */
export function inviteRoom(path: string): string | undefined {
  const match = /^\/join\/(?:([a-zA-Z0-9%-]{1,480})\/(?:owner|collaborator|viewer)\/)?([0-9a-fA-F]{32})\/?$/.exec(path);
  if (!match || match[0] !== path) return;
  const [, project, room] = match;
  if (!project) return room;
  try {
    if (!/[^\p{Alphabetic}\p{Number}-]/u.test(decodeURIComponent(project))) return room;
  } catch {
    // Invalid UTF-8 in the project slug makes the path invalid.
  }
}
