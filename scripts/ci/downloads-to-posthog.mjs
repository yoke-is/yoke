#!/usr/bin/env node
// Sends every release's download totals to PostHog, for the Yoke Analytics page's charts. GitHub
// keeps running totals only, so the daily history is what this has sent. One release_downloads
// event per published release: its tag, .dmg downloads, updates (app.tar.gz) and update checks
// (latest.json), each a total so far. A day sent twice is fine: the page reads the last one.
//
//   GH_TOKEN=... GITHUB_REPOSITORY=yoke-is/yoke POSTHOG_PROJECT_KEY=phc_... node scripts/ci/downloads-to-posthog.mjs
//
// Without the key it reads and sends nothing and exits 0, so a fork sends nothing. Exit 1 when the
// counts can't be read or PostHog doesn't take them. POSTHOG_HOST and POSTHOG_RETRY_MS are for tests.

import { execFileSync } from "node:child_process";

const { GITHUB_REPOSITORY, POSTHOG_PROJECT_KEY, POSTHOG_HOST = "https://us.i.posthog.com", POSTHOG_RETRY_MS = "5000" } = process.env;
const TRIES = 3;

/** Every published release (drafts have no downloads): { tag, assets: [{ name, download_count }] }. */
function releases() {
  const jq = ".[] | select(.draft | not) | {tag: .tag_name, assets: [.assets[] | {name, download_count}]} | @json";
  const out = execFileSync("gh", ["api", "--paginate", `repos/${GITHUB_REPOSITORY}/releases?per_page=100`, "--jq", jq], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function event({ tag, assets }, timestamp) {
  const total = (is) => assets.filter((a) => is(a.name)).reduce((n, a) => n + a.download_count, 0);
  return {
    event: "release_downloads",
    distinct_id: "release-downloads",
    timestamp,
    properties: {
      tag,
      dmg: total((name) => name.endsWith(".dmg")),
      updates: total((name) => name.endsWith(".app.tar.gz")),
      checks: total((name) => name === "latest.json"),
      source: "github",
      // These are nobody's downloads in particular, and the sender's address is GitHub's runner.
      $process_person_profile: false,
      $geoip_disable: true,
    },
  };
}

async function send(batch) {
  const body = JSON.stringify({ api_key: POSTHOG_PROJECT_KEY, batch });
  for (let tried = 1; ; tried++) {
    let why;
    let again = true;
    try {
      const res = await fetch(`${POSTHOG_HOST}/batch/`, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(30_000) });
      if (res.ok) return;
      why = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
      again = res.status === 429 || res.status >= 500;
    } catch (e) {
      why = e.cause?.message ?? e.message;
    }
    if (!again || tried === TRIES) throw new Error(why);
    await new Promise((r) => setTimeout(r, Number(POSTHOG_RETRY_MS)));
  }
}

if (!POSTHOG_PROJECT_KEY) {
  console.log("::notice::Download totals not sent to PostHog: repo secret POSTHOG_PROJECT_KEY not set.");
} else {
  try {
    const now = new Date().toISOString();
    const batch = releases().map((r) => event(r, now));
    if (!batch.length) throw new Error("GitHub listed no releases");
    for (const { properties: p } of batch) console.log(`${p.tag}: ${p.dmg} .dmg, ${p.updates} updates, ${p.checks} update checks`);
    await send(batch);
    console.log(`Sent ${batch.length} releases' download totals to PostHog.`);
  } catch (e) {
    console.log(`::error::Download totals not sent to PostHog: ${e.message}`);
    process.exitCode = 1;
  }
}
