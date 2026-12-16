const origins = ["https://app.yoke.is", "https://app-staging.yoke.is"];

/** CORS grants browser access, never authentication. Native clients send no Origin. */
export async function browserAccess(request: Request, next: () => Promise<Response>): Promise<Response> {
  const path = new URL(request.url).pathname;
  const origin = request.headers.get("origin");
  const allowed = origin !== null && origins.includes(origin);
  if (/^\/api\/rooms\/[0-9a-f]{32}\/ws$/.test(path) && origin !== null && !allowed)
    return Response.json({ error: "origin_not_allowed" }, { status: 403, headers: { "cache-control": "no-store" } });
  const method = path === "/api/health" ? "GET" : path === "/api/account" ? "DELETE"
    : /^\/api\/rooms\/[0-9a-f]{32}\/redeem$/.test(path) ? "POST" : null;
  if (!method) return next();
  const response = request.method === "OPTIONS" && allowed ? new Response(null, { status: 204 }) : await next();
  const headers = new Headers(response.headers);
  headers.append("vary", "Origin");
  if (allowed) {
    headers.set("access-control-allow-origin", origin!);
    headers.set("access-control-allow-methods", method);
    headers.set("access-control-allow-headers", "authorization, content-type");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
