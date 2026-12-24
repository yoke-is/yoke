import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = new URL("./downloads-to-posthog.mjs", import.meta.url).pathname;
const asset = (name, download_count) => ({ name, download_count });
const RELEASES = [
  { tag: "v0.1.35", assets: [asset("latest.json", 64), asset("Yoke.dmg", 2), asset("Yoke_0.1.35_aarch64.app.tar.gz", 8), asset("Yoke_0.1.35_aarch64.app.tar.gz.sig", 5), asset("Yoke_0.1.35_aarch64.dmg", 3)] },
  { tag: "v0.1.0", assets: [] },
];

const cleanups = [];
afterEach(async () => { for (const undo of cleanups.splice(0)) await undo(); });

/** Runs the script against a stand-in PostHog, which gives `answers` in turn and the last one from
 *  then on, and a stand-in gh, which prints `releases` as gh's --jq does, one to a line. */
async function run({ answers = [200], releases = RELEASES, key = "phc_test", gh = "" } = {}) {
  const got = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const status = answers[Math.min(got.length, answers.length - 1)];
      got.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(status).end(status === 200 ? '{"status":"Ok"}' : "no such project");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "downloads-to-posthog-"));
  cleanups.push(() => new Promise((r) => server.close(r)), () => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "releases"), releases.map((r) => `${JSON.stringify(r)}\n`).join(""));
  writeFileSync(join(dir, "gh"), `#!/bin/bash\necho "$*" >> "${dir}/asked"\n${gh}\ncat "${dir}/releases"\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const child = spawn(process.execPath, [SCRIPT], {
    env: { PATH: `${dir}:/usr/bin:/bin`, GITHUB_REPOSITORY: "yoke-is/yoke", POSTHOG_PROJECT_KEY: key, POSTHOG_HOST: `http://127.0.0.1:${server.address().port}`, POSTHOG_RETRY_MS: "1" },
  });
  let out = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => { out += d; });
  const code = await new Promise((r) => child.on("close", r));
  return { code, out, got };
}

describe("the day's download totals, to PostHog", () => {
  it("sends one event per release, with GitHub's numbers", async () => {
    const { code, out, got } = await run();
    expect(out).toContain("Sent 2 releases' download totals to PostHog.");
    expect(code).toBe(0);
    expect(got).toHaveLength(1);
    expect(got[0].url).toBe("/batch/");
    const quiet = { source: "github", $process_person_profile: false, $geoip_disable: true };
    const timestamp = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(got[0].body).toEqual({
      api_key: "phc_test",
      batch: [
        { event: "release_downloads", distinct_id: "release-downloads", timestamp, properties: { tag: "v0.1.35", dmg: 5, updates: 8, checks: 64, ...quiet } },
        { event: "release_downloads", distinct_id: "release-downloads", timestamp, properties: { tag: "v0.1.0", dmg: 0, updates: 0, checks: 0, ...quiet } },
      ],
    });
  });

  it("reads and sends nothing without the project key, as in a fork, and passes", async () => {
    const { code, out, got } = await run({ key: "", gh: "echo 'gh was asked'; exit 1" });
    expect(got).toEqual([]);
    expect(out).toBe("::notice::Download totals not sent to PostHog: repo secret POSTHOG_PROJECT_KEY not set.\n");
    expect(code).toBe(0);
  });

  it("tries again when PostHog is briefly down", async () => {
    const { code, got } = await run({ answers: [503, 200] });
    expect(got).toHaveLength(2);
    expect(got[1].body).toEqual(got[0].body);
    expect(code).toBe(0);
  });

  it("fails, saying why and never the key, when PostHog keeps failing or refuses", async () => {
    const down = await run({ answers: [503] });
    expect(down.got).toHaveLength(3);
    expect(down.code).toBe(1);
    expect(down.out).toContain("::error::Download totals not sent to PostHog: HTTP 503");
    const refused = await run({ answers: [401] });
    expect(refused.got).toHaveLength(1);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("HTTP 401: no such project");
    expect(down.out + refused.out).not.toContain("phc_test");
  });

  it("fails and sends nothing when GitHub's counts can't be read, or there are none", async () => {
    const unread = await run({ gh: "echo 'HTTP 502' >&2; exit 1" });
    expect(unread.got).toEqual([]);
    expect(unread.code).toBe(1);
    expect(unread.out).toContain("HTTP 502");
    const none = await run({ releases: [] });
    expect(none.got).toEqual([]);
    expect(none.code).toBe(1);
  });
});
