// A private app's own data for the person using it, at /__yoke/data on the app's address. The app's page
// calls it with fetch; the relay keeps the data and works out who is asking from their Yoke session.

import { APP_KEY, matchable, MAX_APP_VALUE_BYTES } from "../../relay/src/appData";
import { textWithin } from "../../relay/src/body";
import { createHostingCheck } from "../../relay/src/hostingCheck";

const PATH = "/__yoke/data";
export const asksForData = (path: string) => path === PATH || path.startsWith(PATH + "/");

export const answer = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", ...headers } });
export const failed = (error: string, status: number, headers?: Record<string, string>) => answer({ error }, status, headers);

/** Whether the app's own page sent this. Every hosted app is a neighbour on one domain, and a browser sends
 *  the session cookie with a neighbour's request too, so the cookie alone doesn't say which app is asking. */
export function fromOwnPage(request: Request, origin: string): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return false;
  const sent = request.headers.get("origin");
  // Browsers name the origin on every POST, PUT and DELETE. A read without one can't be seen by another origin.
  return sent === null ? request.method === "GET" : sent === origin;
}

/** The version a change expects: `If-Match: "<version>"`, or `If-None-Match: *` for a key with no value yet. */
function expected(request: Request): string | null | undefined {
  const match = request.headers.get("if-match"), none = request.headers.get("if-none-match");
  if (match === null && none === null) return undefined;
  if (none !== null) return match === null && none.trim() === "*" ? "none" : null;
  const version = /^(?:W\/)?"([^"]*)"$/.exec(match!.trim())?.[1];
  return version && version !== "none" && matchable(version) ? version : null;
}

/** `relay` is null when this environment is set up wrongly. `paused` hears when the app is. */
export async function handleData(request: Request, relay: string | null, name: string, token: string, secret: string, transport: typeof fetch, paused?: () => void): Promise<Response> {
  if (!relay) return failed("unavailable", 503);
  const url = new URL(request.url);
  if (!["GET", "PUT", "DELETE"].includes(request.method)) return failed("method_not_allowed", 405, { allow: "GET, PUT, DELETE" });
  if (!fromOwnPage(request, url.origin)) return failed("own_page_only", 403);
  const key = url.pathname === PATH ? undefined : url.pathname.slice(PATH.length + 1);
  if (key === undefined ? request.method === "PUT" : !APP_KEY.test(key)) return failed("invalid_key", 400);
  const match = request.method === "GET" ? undefined : expected(request);
  if (match === null || (key === undefined && match !== undefined)) return failed("invalid_version", 400);
  let body: string | undefined;
  if (request.method === "PUT") {
    const read = await textWithin(request, MAX_APP_VALUE_BYTES);
    if (read instanceof Response) return failed("value_too_large", 413);
    if (!read.text) return failed("invalid_json", 400);
    body = read.text;
  }
  try {
    const target = `${relay}/api/preview-data/${name}${key ? `/${key}` : ""}${match ? `?match=${match}` : ""}`;
    const kept = await transport(await createHostingCheck(target, token, secret, Date.now(), { method: request.method, body }));
    const version = kept.headers.get("x-yoke-version");
    const tag: Record<string, string> = version ? { etag: `"${version}"` } : {};
    if (kept.ok) return answer(await kept.json(), 200, tag);
    const said = (await kept.json<{ error?: unknown }>().catch(() => null))?.error;
    // The relay's 402 is about the app's own bill, which its visitors can't pay.
    if (kept.status === 402) { paused?.(); return failed("paused", 503); }
    if (typeof said === "string" && [400, 403, 404, 409, 412, 429].includes(kept.status)) return failed(said, kept.status, tag);
  } catch { /* Answered below, as any other failure to reach the relay. */ }
  return failed("unavailable", 503);
}
