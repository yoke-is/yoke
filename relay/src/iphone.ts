// What yoke.is serves for the iPhone app's own claim on it: Apple's association file, and the
// address its sign-in ends on.

import type { PushEnv } from "./push";

/** The file Apple reads to let the iPhone app claim this host for its sign-in, and message links
 *  (`/m/…`) alone among its pages: every other yoke.is link still opens in the browser. The team and bundle
 *  id are the ones push uses; without both, no app may claim it. */
export function appleAppSiteAssociation(env: Pick<PushEnv, "APNS_TEAM_ID" | "APNS_TOPIC">): Response {
  const team = env.APNS_TEAM_ID?.trim(), app = env.APNS_TOPIC?.trim();
  if (!team || !app) return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const id = `${team}.${app}`;
  return new Response(JSON.stringify({ webcredentials: { apps: [id] }, applinks: { details: [{ appIDs: [id], components: [{ "/": "/m/*" }] }] } }), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" },
  });
}

/** iOS hands this address to the app before loading it, so a person sees the page only when that
 *  didn't happen. It never reads or shows the code in its query. */
export function iphoneCallbackPage(): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Log in to Yoke</title>
<style>
  body { font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; margin: 0; background: #faf9f6; color: #1d1d1b; }
  main { max-width: 34rem; margin: 20vh auto; padding: 0 1.5rem; display: flex; align-items: flex-start; gap: .75rem; font-size: 1.2rem; }
  img { height: 2rem; width: auto; }
  p { margin: 0; }
</style>
</head>
<body>
<main><img src="/auth-logo.svg" alt=""><p>Yoke on your iPhone didn't get your sign-in. Close this page and log in again in the app.</p></main>
</body>
</html>
`;
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  } });
}
