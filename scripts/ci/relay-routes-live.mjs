#!/usr/bin/env node
// Says whether the production relay's Cloudflare routes match relay/wrangler.toml on this checkout.
// A route added to or removed from wrangler.toml changes nothing on yoke.is until the production
// relay is deployed again: a removed route keeps sending its paths to the relay, and an added one
// sends them to the site. The live relay names the commit it was deployed from in /api/health
// (stamped by `npm run deploy:production`), so this compares the yoke.is routes wrangler.toml lists
// at that commit with the ones it lists here.
//
//   node scripts/ci/relay-routes-live.mjs
//
// Only the route paths are compared. Exit 0 when they match, 1 when they differ, 2 when it can't tell
// (yoke.is didn't answer, the live relay names no commit or one with uncommitted changes, or that
// commit isn't in this clone's history or lists no routes): an unknown is not a pass.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relayRoutes } from "./release-gate.mjs";

const HEALTH_URL = "https://yoke.is/api/health";

export function routeDrift(liveToml, mainToml) {
  const live = new Set(relayRoutes(liveToml));
  const main = new Set(relayRoutes(mainToml));
  return { added: [...main].filter((r) => !live.has(r)), removed: [...live].filter((r) => !main.has(r)) };
}

// health: the parsed /api/health answer. showAt(sha): wrangler.toml at that commit, or null when the
// commit isn't in this clone. Returns { code, lines } for the caller to print and exit with.
export function check(health, showAt, mainToml) {
  const stamp = typeof health?.commit === "string" ? health.commit : null;
  if (!stamp) return { code: 2, lines: [`${HEALTH_URL} names no commit, so the live relay's routes can't be told. Deploy it with \`npm run deploy:production\` in relay/, which stamps the commit.`] };
  const sha = stamp.replace(/-dirty$/, "");
  if (!/^[0-9a-f]{40}$/.test(sha)) return { code: 2, lines: [`${HEALTH_URL} names "${stamp}", not a commit.`] };
  if (stamp !== sha) return { code: 2, lines: [`The live relay was deployed from ${sha} with uncommitted changes, so its routes can't be told from that commit.`] };
  const liveToml = showAt(sha);
  if (liveToml == null) return { code: 2, lines: [`The live relay was deployed from ${sha}, which isn't in this clone's history (fetch it, or it was never pushed).`] };
  const lines = [`The live relay was deployed from ${sha}.`];
  // An older wrangler.toml at the live commit may predate the format relayRoutes reads; main's must
  // match it (the release gate reads it too), so a throw on main's is left to fail loudly.
  try {
    relayRoutes(liveToml);
  } catch (e) {
    return { code: 2, lines: [...lines, `The routes at that commit can't be read: ${e.message}`] };
  }
  const { added, removed } = routeDrift(liveToml, mainToml);
  if (!added.length && !removed.length) return { code: 0, lines: [...lines, "Its yoke.is routes match relay/wrangler.toml."] };
  if (added.length) lines.push(`Listed in relay/wrangler.toml but not live yet: ${added.join(", ")}`);
  if (removed.length) lines.push(`Removed from relay/wrangler.toml but still live: ${removed.join(", ")}`);
  lines.push("Deploy the production relay from main to bring them in line.");
  return { code: 1, lines };
}

function showAt(sha) {
  try {
    return execFileSync("git", ["show", `${sha}:relay/wrangler.toml`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let health;
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    health = await res.json();
  } catch (e) {
    console.log(`${HEALTH_URL} didn't answer: ${e.message}`);
    process.exit(2);
  }
  const mainToml = readFileSync(new URL("../../relay/wrangler.toml", import.meta.url), "utf8");
  const { code, lines } = check(health, showAt, mainToml);
  for (const l of lines) console.log(l);
  process.exit(code);
}
