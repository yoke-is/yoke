import { projectRoute } from "./projectRoutes";

const origins = ["https://app.yoke.is", "https://app-staging.yoke.is"];

/** Guest browser policy; native control-mail sockets retain their separate challenge auth. */
export async function browserAccess(request: Request, next: () => Promise<Response>): Promise<Response> {
  const path = new URL(request.url).pathname;
  const origin = request.headers.get("origin");
  const allowed = origin !== null && origins.includes(origin);
  if (/^\/api\/rooms\/[0-9a-f]{32}\/ws$/.test(path) && origin !== null && !allowed)
    return Response.json({ error: "origin_not_allowed" }, { status: 403, headers: { "cache-control": "no-store" } });
  const project = projectRoute(path);
  const method = path === "/api/health" ? "GET" : path === "/api/account" ? "DELETE"
    : /^\/api\/rooms\/[0-9a-f]{32}\/(redeem|leave)$/.test(path) ? "POST" : project?.methods.join(", ");
  if (!method) return next();
  const response = request.method === "OPTIONS" && allowed ? new Response(null, { status: 204 }) : await next();
  const result = new Response(response.body, response);
  const headers = result.headers;
  headers.append("vary", "Origin");
  // A browser lets a page GET whatever its preflight allowed, so the answer itself has to say no.
  if (allowed && (request.method === method || project?.methods.includes(request.method) || request.method === "OPTIONS")) {
    headers.set("access-control-allow-origin", origin!);
    headers.set("access-control-allow-methods", method);
    headers.set("access-control-allow-headers", "authorization, content-type");
  }
  return result;
}
