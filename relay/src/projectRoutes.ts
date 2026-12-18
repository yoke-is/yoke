const root = "/api/projects";
export function projectRoute(path: string) {
  if (path === root) return { methods: ["GET", "POST"], id: "", collection: "", key: "" };
  const match = /^\/api\/projects\/([0-9a-f]{32})(?:\/(?:(members)(?:\/([0-9a-f]{32}))?|(accept)\/([0-9a-f]{32})|(consoles)\/([a-zA-Z0-9_-]{1,64})))?$/.exec(path);
  if (!match) return null;
  const [, id, members, member, accept, invite, consoles, agent] = match;
  return {
    id, collection: members || accept || consoles || "", key: member || invite || agent || "",
    methods: consoles ? ["PUT", "DELETE"] : member ? ["DELETE"] : members || accept ? ["POST"] : ["GET", "PUT", "DELETE"],
  };
}
export type Route = NonNullable<ReturnType<typeof projectRoute>>;
