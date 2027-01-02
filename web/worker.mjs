export const WEB_ORIGINS = {
  staging: {
    relay: "https://relay-staging.yoke.is",
    issuer: "https://accepted-rattler-8017.clerk.accounts.dev",
  },
  production: {
    relay: "https://yoke.is",
    issuer: "https://clerk.yoke.is",
  },
};

export function webConfig(env) {
  const relay = env.RELAY_ORIGIN;
  const issuer = env.CLERK_ISSUER;
  const clientId = env.CLERK_CLIENT_ID?.trim();
  const known = Object.values(WEB_ORIGINS).some(origins => origins.relay === relay && origins.issuer === issuer);
  return known && clientId ? { relay, trustedRelays: [relay], issuer, clientId } : null;
}

export function webHeaders(config) {
  const connect = config ? [config.relay, config.relay.replace(/^https:/, "wss:"), config.issuer] : [];
  return {
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      "manifest-src 'self'",
      ["connect-src 'self'", ...connect].join(" "),
      "worker-src 'self' blob:",
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "trusted-types yoke-markup",
      "require-trusted-types-for 'script'",
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
}

export default {
  async fetch(request, env) {
    const config = webConfig(env);
    const url = new URL(request.url);
    let response;
    if (!config) {
      response = new Response("Web app configuration unavailable", { status: 503 });
    } else if (request.method !== "GET" && request.method !== "HEAD") {
      response = new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    } else if (url.pathname === "/health.json") {
      // The commit this was deployed from, which the deploy command sets (package.json). scripts/ci/web-live.mjs reads it.
      response = Response.json({ service: "yoke-web", commit: env.BUILD_COMMIT ?? null }, { headers: { "Cache-Control": "no-store" } });
    } else if (url.pathname === "/web-config.json") {
      response = Response.json(config, { headers: { "Cache-Control": "no-store" } });
    } else {
      if (url.pathname === "/" || url.pathname === "/oauth/callback" || /^\/(join\/[0-9a-f]{32}|live\/[0-9a-f]{32}\/[0-9a-f]{32})\/?$/.test(url.pathname)) {
        // Only the app's entry points serve its HTML. The asset request needs no callback query.
        url.pathname = "/index.html";
        url.search = "";
      }
      response = await env.ASSETS.fetch(new Request(url, request));
    }
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(webHeaders(config))) headers.set(name, value);
    return new Response(request.method === "HEAD" ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
