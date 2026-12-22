/** What people read for a role. The stored and sent values are older than these words: "owner" is
 *  an Admin's, and the project's one Owner, who runs it, is "host". */
export const ROLE_NAMES = { owner: "Admin", lead: "Team lead", collaborator: "Collaborator", viewer: "Viewer" } as const;

/** A role's name. One this window doesn't know yet reads as the relay names it, never as another
 *  role. */
export const roleName = (role: string): string =>
  role === "host" ? "Owner" : Object.hasOwn(ROLE_NAMES, role) ? ROLE_NAMES[role as keyof typeof ROLE_NAMES] : role[0].toUpperCase() + role.slice(1);
