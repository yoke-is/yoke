// Counts views of hosted pages in PostHog, for Yoke Analytics: one `hosted_page_viewed` event for each page
// opened, with the preview's id, the visitor's id for the day, and nothing else. The address, path, project
// name, referrer and signed-in person stay out: a permissioned page's own address can be private.

import { senderAddress } from "../../relay/src/senderAddress";

interface RateLimit { limit(options: { key: string }): Promise<{ success: boolean }> }
export interface ViewsEnv {
  /** The PostHog project's public token. Without it, or without a VISITOR_SALT of 32 characters or more, nothing is counted. */
  POSTHOG_PROJECT_TOKEN?: string;
  /** Keys the visitors' ids: anyone with it could work out an id's address by trying them all. */
  VISITOR_SALT?: string;
  /** Views from one address, then of one page, then all of them. Any of these missing or failing means no
   *  count, since a public page could otherwise be used to fill the PostHog project. The first goes by the
   *  address alone: a browser's name is the sender's to change. */
  SENDER_VIEWS_RL?: RateLimit;
  PAGE_VIEWS_RL?: RateLimit;
  ALL_VIEWS_RL?: RateLimit;
}

const CAPTURE = "https://us.i.posthog.com/i/v0/e/";
// 'Cubot' is a make of phone.
const BOT = /(?<!cu)bot|crawl|spider|slurp|headless|preview|facebookexternalhit/i;

/** Whether this is a person opening a page: not one of its files, a frame (such as a Use card's live
 *  preview; Safari before 16.4 doesn't say, so its frames count), a prefetch, a bot, Yoke's own headless screenshot, or someone who asks not to be tracked. */
export function isView(request: Request, response: Response): boolean {
  const said = (name: string) => request.headers.get(name) ?? "";
  return request.method === "GET" && response.ok
    && (response.headers.get("content-type") ?? "").startsWith("text/html")
    && said("accept").includes("text/html") && ["", "document"].includes(said("sec-fetch-dest"))
    && !/prefetch|prerender/.test(said("sec-purpose") + said("purpose"))
    && said("dnt") !== "1" && said("sec-gpc") !== "1"
    && said("user-agent") !== "" && !BOT.test(said("user-agent"));
}

/** The visitor's id for one Pacific day, the day yoke.is counts its visitors by. */
export async function visitorId(request: Request, salt: string, now = new Date()): Promise<string> {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const bytes = (s: string) => new TextEncoder().encode(s);
  const key = await crypto.subtle.importKey("raw", bytes(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(JSON.stringify(["hosted-visitor", day, senderAddress(request), request.headers.get("user-agent") ?? ""]))));
  return "day_" + [...mac.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Counts a view of `page` if this was one. Never throws: a failed count changes nothing for the visitor. */
export async function countView(page: string, request: Request, response: Response, env: ViewsEnv, send: typeof fetch = fetch): Promise<void> {
  try {
    if (!env.POSTHOG_PROJECT_TOKEN || (env.VISITOR_SALT?.length ?? 0) < 32 || !env.SENDER_VIEWS_RL || !env.PAGE_VIEWS_RL || !env.ALL_VIEWS_RL || !request.headers.has("cf-connecting-ip") || !isView(request, response)) return;
    if (!(await env.SENDER_VIEWS_RL.limit({ key: senderAddress(request) })).success) return;
    if (!(await env.PAGE_VIEWS_RL.limit({ key: page })).success) return;
    if (!(await env.ALL_VIEWS_RL.limit({ key: "all" })).success) return;
    const visitor = await visitorId(request, env.VISITOR_SALT!);
    const answer = await send(CAPTURE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: env.POSTHOG_PROJECT_TOKEN, event: "hosted_page_viewed", distinct_id: visitor,
        properties: { page, $process_person_profile: false, $geoip_disable: true },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!answer.ok) console.error("hosted page view not counted: HTTP", answer.status);
  } catch (e) {
    console.error("hosted page view not counted:", e instanceof Error ? e.name : "error");
  }
}
