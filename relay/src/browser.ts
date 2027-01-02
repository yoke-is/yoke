const origins = ["https://app.yoke.is", "https://app-staging.yoke.is"];

/** Guest browser policy; native control-mail sockets retain their separate challenge auth. */
export async function browserAccess(request: Request, next: () => Promise<Response>): Promise<Response> {
  const path = new URL(request.url).pathname;
  const origin = request.headers.get("origin");
  const allowed = origin !== null && origins.includes(origin);
  const stream = /^\/api\/projects\/[0-9a-f]{32}\/streams\//.test(path);
  if ((stream ? path.endsWith("/ws") : /^\/api\/(rooms|projects)\/[0-9a-f]{32}\/ws$/.test(path)) && origin !== null && !allowed)
    return Response.json({ error: "origin_not_allowed" }, { status: 403, headers: { "cache-control": "no-store" } });
  // Making a project on the server from the web app: the person's own org, then a room in it. Listing
  // rooms (GET /api/rooms) stays the Mac app's.
  const methods = path === "/api/health" ? ["GET"] : path === "/api/projects" ? ["GET"] : path === "/api/account" ? ["DELETE", "PATCH"] : path === "/api/account/projects" ? ["GET"]
    : path === "/api/orgs/own" || path === "/api/rooms" ? ["POST"]
    : /^\/api\/rooms\/[0-9a-f]{32}\/(redeem|leave|call)$/.test(path) ? ["POST"]
    // A live stream's viewer only reads, with the link's token in a header of its own.
    : stream ? ["GET"]
    : /^\/api\/projects\/[0-9a-f]{32}\//.test(path) ? ["GET", "POST", "PATCH", "DELETE"] : null;
  if (!methods) return next();
  const response = request.method === "OPTIONS" && allowed ? new Response(null, { status: 204 }) : await next();
  const result = new Response(response.body, response);
  const headers = result.headers;
  headers.append("vary", "Origin");
  // A browser lets a page GET whatever its preflight allowed, so the answer itself has to say no.
  if (allowed && (methods.includes(request.method) || request.method === "OPTIONS")) {
    headers.set("access-control-allow-origin", origin!);
    headers.set("access-control-allow-methods", methods.join(", "));
    headers.set("access-control-allow-headers", stream ? "authorization, x-yoke-stream-token" : "authorization, content-type");
  }
  return result;
}
