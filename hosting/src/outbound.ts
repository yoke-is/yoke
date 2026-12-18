/** User Workers get no service bindings. All global fetch egress passes through here. */
export function blockedHost(host: string, extra = ""): boolean {
  const normalized = host.toLowerCase().replace(/\.+$/, "");
  const roots = ["yoke.is", "yoke-is.workers.dev", "sparkle.ai", "localhost", "local", "internal", "clerk.com", "clerk.accounts.dev", "accounts.dev", ...extra.toLowerCase().split(/[\s,]+/).filter(Boolean)];
  if (roots.some(root => normalized === root || normalized.endsWith("." + root))) return true;
  // Numeric hosts are denied as a class, including alternate spellings normalized by URL.
  return normalized.includes(":") || /^[0-9.]+$/.test(normalized);
}

export default {
  async fetch(request: Request, env: { BLOCKED_HOSTS?: string; tenant?: { domain?: string } }): Promise<Response> {
    const url = new URL(request.url);
    const blocked = [env.BLOCKED_HOSTS, env.tenant?.domain].filter(Boolean).join(" ");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || blockedHost(url.hostname, blocked)) return new Response("Destination refused.", { status: 403 });
    // Return redirects to the caller: the next fetch must pass this policy again.
    const headers = new Headers(request.headers); headers.delete("host");
    return fetch(new Request(request, { headers, redirect: "manual" }));
  },
};
