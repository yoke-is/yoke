#!/usr/bin/env node
// Accepted sign-ins per day on one relay, by the Clerk instance they came from (primary or alt),
// read from the Workers Analytics Engine dataset the relay writes them to (wrangler.toml, SIGN_INS).
//
//   CLOUDFLARE_API_TOKEN=… node scripts/sign-ins.mjs DATASET [DAYS]
//
// The token needs Account Analytics read. CLOUDFLARE_ACCOUNT_ID names the account; without it the
// token's only account is used. Each row counts tokens the relay accepted (one per authenticated
// request or socket), not people. Analytics Engine samples heavy days, so a count is an estimate;
// a day with none at all reads 0 exactly. No data point in the whole window, or an instance other
// than primary and alt, exits 3: a wrong dataset name would otherwise read as zero alt sign-ins.
const [dataset, daysArg = "30"] = process.argv.slice(2);
const days = Number(daysArg);
if (!/^[a-z0-9_]+$/.test(dataset ?? "") || !Number.isInteger(days) || days < 1 || days > 90) {
  console.error("usage: sign-ins.mjs DATASET [DAYS 1-90]");
  process.exit(2);
}
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) {
  console.error("sign-ins: set CLOUDFLARE_API_TOKEN");
  process.exit(2);
}
const api = (process.env.CLOUDFLARE_API_URL ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
const auth = { authorization: `Bearer ${token}` };

async function account() {
  if (process.env.CLOUDFLARE_ACCOUNT_ID) return process.env.CLOUDFLARE_ACCOUNT_ID;
  const r = await fetch(`${api}/accounts`, { headers: auth });
  const body = await r.json().catch(() => null);
  const ids = body?.result?.map((a) => a.id) ?? [];
  if (!r.ok || ids.length !== 1) {
    console.error(`sign-ins: couldn't pick an account (HTTP ${r.status}, ${ids.length} accounts); set CLOUDFLARE_ACCOUNT_ID`);
    process.exit(1);
  }
  return ids[0];
}

// Whole UTC days: the window starts at midnight UTC, DAYS - 1 days before today.
const today = new Date();
const dayStart = (back) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - back));
const since = dayStart(days - 1).toISOString().replace("T", " ").slice(0, 19);
const sql = `SELECT formatDateTime(timestamp, '%Y-%m-%d') AS day, blob1 AS instance,
  SUM(_sample_interval * double1) AS sign_ins
  FROM ${dataset} WHERE timestamp >= toDateTime('${since}')
  GROUP BY day, instance ORDER BY day`;
const r = await fetch(`${api}/accounts/${await account()}/analytics_engine/sql`, { method: "POST", headers: auth, body: sql });
const text = await r.text();
if (!r.ok) {
  console.error(`sign-ins: Analytics Engine said HTTP ${r.status}: ${text.slice(0, 300)}`);
  process.exit(1);
}
let rows;
try {
  rows = JSON.parse(text).data ?? [];
} catch {
  console.error(`sign-ins: Analytics Engine's answer isn't JSON: ${text.slice(0, 300)}`);
  process.exit(1);
}
const perDay = new Map();
const unknown = new Set();
for (const row of rows) {
  if (row.instance !== "primary" && row.instance !== "alt") {
    unknown.add(String(row.instance));
    continue;
  }
  const counts = perDay.get(row.day) ?? { primary: 0, alt: 0 };
  counts[row.instance] = Math.round(Number(row.sign_ins));
  perDay.set(row.day, counts);
}
if (unknown.size) {
  console.error(`sign-ins: rows for instances this table doesn't show: ${[...unknown].join(", ")}`);
  process.exit(3);
}
if (!rows.length) {
  console.error(`sign-ins: no data points at all in ${dataset} for ${days} days: check the dataset name and that the relay was deployed with SIGN_INS bound`);
  process.exit(3);
}
// Every day in the window gets a line, so a day with no sign-ins reads 0 rather than going missing.
console.log("day         primary  alt");
for (let i = days - 1; i >= 0; i--) {
  const day = dayStart(i).toISOString().slice(0, 10);
  const c = perDay.get(day) ?? { primary: 0, alt: 0 };
  console.log(`${day}  ${String(c.primary).padStart(7)}  ${String(c.alt).padStart(3)}`);
}
