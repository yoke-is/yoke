// Counts views of hosted pages in PostHog, for Yoke Analytics: one `hosted_page_viewed` event for each page
// opened, with the preview's id, the visitor's id for that page and day, and the day. The address, path,
// project name, referrer and signed-in person stay out: a permissioned page's own address can be private.

import { senderAddress } from "../../relay/src/senderAddress";

interface RateLimit { limit(options: { key: string }): Promise<{ success: boolean }> }
export interface ViewsEnv {
  /** The token of a PostHog project of its own. Without it nothing is counted. */
  POSTHOG_PROJECT_TOKEN?: string;
  /** Views from one address, then of one page, then all of them. Any of these missing or failing means no
   *  count, since a public page could otherwise be used to fill the PostHog project. The first goes by the
   *  address alone: a browser's name is the sender's to change. */
  SENDER_VIEWS_RL?: RateLimit;
  PAGE_VIEWS_RL?: RateLimit;
  ALL_VIEWS_RL?: RateLimit;
}

const CAPTURE = "https://us.i.posthog.com/i/v0/e/";
// Only the ones that say so. 'Cubot' is a make of phone.
const BOT = /(?<!cu)bot|crawl|spider|slurp|headless|preview|facebookexternalhit|^whatsapp|lighthouse|inspectiontool/i;

export const countsViews = (env: ViewsEnv) => !!(env.POSTHOG_PROJECT_TOKEN && env.SENDER_VIEWS_RL && env.PAGE_VIEWS_RL && env.ALL_VIEWS_RL);

/** Whether this is a person opening a page: not one of its files, a frame (such as a Use card's live
 *  preview; Safari before 16.4 doesn't say, so its frames count), a prefetch, a bot that says so, Yoke's own
 *  headless screenshot, or someone who asks not to be tracked. */
export function asksForPage(request: Request): boolean {
  const said = (name: string) => request.headers.get(name) ?? "";
  return request.method === "GET" && request.headers.has("cf-connecting-ip")
    && said("accept").includes("text/html") && ["", "document"].includes(said("sec-fetch-dest"))
    && !/prefetch|prerender/.test(said("sec-purpose") + said("purpose"))
    && said("dnt") !== "1" && said("sec-gpc") !== "1"
    && said("user-agent") !== "" && !BOT.test(said("user-agent"));
}

/** The relay's secret for this page and day is the key, so ids can't be matched across pages or days, or
 *  tied to an address by trying them all, without a secret the relay deletes when the day ends. */
async function visitorId(request: Request, secret: string): Promise<string> {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(`${senderAddress(request)}\n${request.headers.get("user-agent") ?? ""}`)));
  return "day-" + [...mac.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function dayOf(visitors: unknown): { day: string; secret: string } | null {
  const { day, secret } = (visitors ?? {}) as { day?: unknown; secret?: unknown };
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) && typeof secret === "string" && /^[a-f0-9]{64}$/.test(secret) ? { day, secret } : null;
}

/** Counts a view of `page`, for a request that `asksForPage`, if it was answered with one. `visitors` is the
 *  relay's day and secret. Never throws: a failed count changes nothing for the visitor. */
export async function countView(page: string, visitors: unknown, request: Request, response: Response, env: ViewsEnv, send: typeof fetch = fetch): Promise<void> {
  try {
    const today = dayOf(visitors);
    if (!today || !countsViews(env) || !response.ok || !(response.headers.get("content-type") ?? "").startsWith("text/html")) return;
    if (!(await env.SENDER_VIEWS_RL!.limit({ key: senderAddress(request) })).success) return;
    if (!(await env.PAGE_VIEWS_RL!.limit({ key: page })).success) return;
    if (!(await env.ALL_VIEWS_RL!.limit({ key: "all" })).success) return;
    const answer = await send(CAPTURE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: env.POSTHOG_PROJECT_TOKEN, event: "hosted_page_viewed", distinct_id: await visitorId(request, today.secret),
        // The day alone, not the moment: midnight Pacific in winter, 1 am in summer.
        timestamp: `${today.day}T08:00:00Z`,
        properties: { page, $process_person_profile: false, $geoip_disable: true },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!answer.ok) console.error("hosted page view not counted: HTTP", answer.status);
  } catch (e) {
    console.error("hosted page view not counted:", e instanceof Error ? e.name : "error");
  }
}
