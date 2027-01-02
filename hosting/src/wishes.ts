// "I wish…": a page of Yoke's own on a private app's address, where someone signed in tells the people who
// make the app what they wish it did. The app's own server code sees none of it; the relay keeps the words
// until the makers' Yoke has them, and works out who is asking from their Yoke session.

import { textWithin, MAX_JSON_BYTES } from "../../relay/src/body";
import { createHostingCheck } from "../../relay/src/hostingCheck";
import { WISH_ID, wishWords, type OwnWish } from "../../relay/src/wishes";
import { answer, failed, fromOwnPage } from "./data";
import { BACK, wishBody, WISH_SCRIPT, WISH_STYLE } from "./wishPage";

export const WISH_PAGE = "/__yoke/wish";
const WISHES = "/__yoke/wishes";
export const asksForWishes = (path: string) => path === WISH_PAGE || path === WISHES || path.startsWith(WISHES + "/");

/** The start of the line under each page, by what the access check says of the app's wishes. */
export const wishLink = (wishes: unknown): string => wishes === "open" || wishes === "closed" ? `<a href="${WISH_PAGE}" rel="nofollow">${wishes === "open" ? "I wish…" : "Your wishes"}</a> · ` : "";

/** A page with `body`, and `state` for its script to read. No other site, nor the app itself, can frame it:
 *  someone could then be led to press Send without seeing what it sends. */
function page(body: string, status: number, state?: unknown): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const script = state === undefined ? "" : `<script type="application/json" id="state">${JSON.stringify(state).replace(/</g, "\\u003c")}</script><script nonce="${nonce}">${WISH_SCRIPT}</script>`;
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>I wish…</title><style nonce="${nonce}">${WISH_STYLE}</style><main>${body}</main>${script}</html>`, { status, headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-robots-tag": "noindex", "referrer-policy": "same-origin", "x-frame-options": "DENY",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  } });
}
const note = (text: string, status: number) => page(`<h1>I wish…</h1><p>${text}</p>${BACK}`, status);

/** `relay` is null when this environment is set up wrongly. `paused` hears when the app is. */
export async function handleWishes(request: Request, relay: string | null, name: string, token: string, secret: string, transport: typeof fetch, paused?: () => void): Promise<Response> {
  const url = new URL(request.url);
  const forPage = url.pathname === WISH_PAGE, id = url.pathname.startsWith(WISHES + "/") ? url.pathname.slice(WISHES.length + 1) : undefined;
  const refuse = (error: string, status: number) => {
    if (!forPage) return failed(error, status);
    if (error === "sign_in_required") return page(`<h1>I wish…</h1><p>Sign up or log in to Yoke to tell the people who make this what you wish it did.</p><p><a class="button" href="/__yoke/sign-in?return=${WISH_PAGE}">Sign up or log in</a></p>${BACK}`, 403, null);
    if (error === "private_only") return note("Wishes work only while this is Private.", 403);
    if (error === "not_found") return note("There is nothing here.", 404);
    if (error === "paused") return note("This is paused.", 503);
    return note("This can't be opened just now. Try again shortly.", 503);
  };
  const allow = forPage ? "GET" : id === undefined ? "GET, POST" : "DELETE";
  if (!allow.split(", ").includes(request.method)) return failed("method_not_allowed", 405, { allow });
  if (!relay) return refuse("unavailable", 503);
  // Opening the page is a visit from anywhere. What it shows can't be read from another site.
  if (!forPage && !fromOwnPage(request, url.origin)) return failed("own_page_only", 403);
  if (id !== undefined && !WISH_ID.test(id)) return failed("not_found", 404);
  let body: string | undefined;
  if (request.method === "POST") {
    const read = await textWithin(request, MAX_JSON_BYTES);
    let said: { id?: unknown; wish?: unknown } | null = null;
    try { if (!(read instanceof Response)) said = JSON.parse(read.text ?? ""); } catch { /* Refused below. */ }
    const wish = wishWords(said?.wish);
    if (wish === null || typeof said?.id !== "string" || !WISH_ID.test(said.id)) return failed("invalid_wish", 400);
    body = JSON.stringify({ id: said.id, wish });
  }
  try {
    const target = `${relay}/api/preview-wishes/${name}${id === undefined ? "" : `/${id}`}`;
    const kept = await transport(await createHostingCheck(target, token, secret, Date.now(), { method: request.method, body }));
    if (kept.status === 204) return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    if (kept.ok) {
      const said = await kept.json<{ open: boolean; blocked: boolean; wishes: OwnWish[] }>();
      return forPage ? page(wishBody(said.open, said.blocked), 200, said.wishes) : answer(said, kept.status);
    }
    // The relay's 402 is about the app's own bill, which its visitors can't pay.
    if (kept.status === 402) { paused?.(); return refuse("paused", 503); }
    const said = (await kept.json<{ error?: unknown }>().catch(() => null))?.error;
    if (typeof said === "string" && [400, 403, 404, 409, 429].includes(kept.status)) return refuse(said, kept.status);
  } catch { /* Answered below, as any other failure to reach the relay. */ }
  return refuse("unavailable", 503);
}
