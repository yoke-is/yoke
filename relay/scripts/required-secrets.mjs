// Stops a deploy while the relay it goes to lacks a Worker secret that ../secrets.json requires there,
// or while its secrets' names can't be read. It reads names only: Cloudflare never returns a value.
//   node scripts/required-secrets.mjs staging|production
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const where = process.argv[2];
const wranglerEnv = { staging: "", production: "production" }[where];
const stop = (why) => {
  console.error(`error: ${where} not deployed: ${why}`);
  process.exit(1);
};
if (wranglerEnv === undefined) {
  console.error("usage: node scripts/required-secrets.mjs staging|production");
  process.exit(2);
}

const relay = fileURLToPath(new URL("..", import.meta.url));
const list = JSON.parse(readFileSync(join(relay, "secrets.json"), "utf8"));
// Run from any folder, it uses this relay's config, and this relay's wrangler when PATH has none.
const PATH = [process.env.PATH, join(relay, "node_modules", ".bin")].join(delimiter);
// CI=1: signed out, wrangler fails instead of waiting at a login prompt.
const run = spawnSync("wrangler", ["secret", "list", "--env", wranglerEnv, "--format", "json"], {
  cwd: relay, encoding: "utf8", env: { ...process.env, PATH, CI: "1" }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
});
let names;
try {
  names = run.status === 0 ? JSON.parse(run.stdout).map((secret) => secret.name) : undefined;
} catch { /* not the list: stop below */ }
if (!names?.every((name) => typeof name === "string")) {
  stop(`couldn't read its Worker secrets' names.\n${run.error?.message ?? ""}${run.stderr ?? ""}`.trimEnd());
}

const missing = Object.entries(list).filter(([name, { required }]) => required.includes(where) && !names.includes(name));
if (missing.length) {
  stop([
    "these Worker secrets aren't set there:",
    ...missing.map(([name, { without }]) => `  ${name} (without it, ${without})`),
    `Set each with: cd "${relay}" && npx wrangler secret put NAME --env="${wranglerEnv}"`,
    "If one is no longer needed there, change relay/secrets.json in a PR.",
  ].join("\n"));
}
console.log(`${where} has every Worker secret relay/secrets.json requires there.`);
