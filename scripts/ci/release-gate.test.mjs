import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messageLinkPage } from "../../relay/src/messageLinkPage";
import { describe, expect, it } from "vitest";
import { canWrite, checkChangelogPage, compiledRelay, docsRelease, evaluate, evaluateNotes, inSite, missingRelayRoutes, neededWith, parseWaivers, readChangelog, readChangeTypes, readDeployed, readHandled, readNotes, readPulls, readRange, readRelease, readSiteCommits, readSiteMain, readSwitchCommits, relayRoutes, releaseNeeds, run } from "./release-gate.mjs";

const feat = { sha: "a".repeat(40), subject: "Board: drag cards (#42)", files: ["src/board.ts"] };
const fix = { sha: "b".repeat(40), subject: "Voice: hold filler (#43)", files: ["src/voice.ts"] };
const chore = { sha: "c".repeat(40), subject: "CI: cache cargo", files: [".github/workflows/ci.yml"] };
const bump = { sha: "d".repeat(40), subject: "Release 0.1.7 (#102)", files: ["package.json"] };
const page = (...shas) => shas.map((s) => `<li class="cl-entry" id="${s.slice(0, 7)}-a-title">`).join("");
const base = {
  siteLive: "1".repeat(40), siteMain: "1".repeat(40), since: "v0.1.6", release: "0.1.7", docsRelease: "0.1.7", commits: [feat, fix, chore], docsCommits: ["1234567 Docs: board"], featuresExists: true,
  featuresCommits: ["7654321 Features: board demo"], changelogHtml: page(feat.sha, fix.sha), changelogStrict: true,
};
const keys = (r, state) => r.gaps.filter((g) => !state || g.state === state).map((g) => g.key);

describe("docsRelease", () => {
  it("reads the release the docs page says it covers", () => {
    expect(docsRelease(`<p class="lede">Yoke is a Mac app. These docs cover the current release, v0.1.8. Rooms arrive in v0.1.9.</p>`)).toBe("0.1.8");
    expect(docsRelease("<p>These docs cover the\n  current release, v0.2.10.</p>")).toBe("0.2.10");
    expect(docsRelease("<p>Docs for Yoke.</p>")).toBe(null);
    expect(docsRelease("These docs cover the current release, v0.2.0-beta.1.")).toBe("0.2.0-beta.1");
    expect(docsRelease("These docs cover the current release, v0.2.0-beta-1+build.5.")).toBe("0.2.0-beta-1+build.5");
  });
  it("compares it with the version the release builds", () => {
    const conf = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
    expect(readRelease()).toBe(conf.version);
    expect(docsRelease(`These docs cover the current release, v${readRelease()}.`)).toBe(readRelease());
  });
});

describe("evaluate", () => {
  it("passes when docs, Features and every changelog entry caught up", () => {
    const r = evaluate(base);
    expect([r.blocked, r.gaps]).toEqual([false, []]);
    expect(r.report).toMatch(/User-visible commits \(2\):\n {2}aaaaaaa Board: drag cards \(#42\)\n {2}bbbbbbb Voice: hold filler/);
    expect(r.report).toMatch(/Docs changes live on yoke\.is \(1\):\n {2}1234567 Docs: board/);
    expect(r.report).toMatch(/Release gate passed\./);
  });

  it("blocks a release with user-visible changes and no docs or Features change", () => {
    const r = evaluate({ ...base, docsCommits: [], featuresCommits: [] });
    expect(r.blocked).toBe(true);
    expect(keys(r, "blocking")).toEqual(["docs", "features"]);
    expect(r.report).toMatch(/BLOCKING docs: no docs change live on yoke\.is since v0\.1\.6\. Fix it, or rerun with --waive docs="/);
    expect(r.report).toMatch(/RELEASE BLOCKED/);
  });

  it("blocks when the docs page still names an older release, or names none", () => {
    const r = evaluate({ ...base, docsRelease: "0.1.3" });
    expect(keys(r, "blocking")).toEqual(["docs-release"]);
    expect(r.report).toMatch(/BLOCKING docs-release: yoke\.is\/docs says it covers v0\.1\.3, but this release is v0\.1\.7/);
    expect(r.report).toMatch(/Docs page: says it covers v0\.1\.3/);
    const none = evaluate({ ...base, docsRelease: null });
    expect(keys(none, "blocking")).toEqual(["docs-release"]);
    expect(none.report).toMatch(/BLOCKING docs-release: yoke\.is\/docs no longer says which release it covers/);
    expect(evaluate({ ...base, docsRelease: "0.1.3", waivers: parseWaivers(["docs-release=a hotfix; the docs describe it already"]) }).blocked).toBe(false);
  });

  it("says which commit yoke.is serves, and that a gap may only need the deploy when main is ahead of it", () => {
    expect(evaluate(base).report).toContain("yoke.is serves yoke-is/yoke-website at 1111111, its main\n");
    const r = evaluate({ ...base, siteMain: "2".repeat(40), docsRelease: "0.1.6", docsCommits: [], featuresCommits: [] });
    expect(r.report).toContain("yoke.is serves yoke-is/yoke-website at 1111111. Its main is at 2222222, which isn't deployed: what is only there doesn't count below\n");
    expect(keys(r, "blocking")).toEqual(["docs", "docs-release", "features"]);
    for (const key of ["docs", "docs-release", "features"]) {
      expect(r.report).toMatch(new RegExp(`BLOCKING ${key}: .*\\. If the fix is already merged to yoke-is/yoke-website, deploy it to yoke\\.is\\. Otherwise fix it, or rerun with --waive ${key}=`));
    }
    // Being behind is no gap by itself.
    expect(evaluate({ ...base, siteMain: "2".repeat(40) }).gaps).toEqual([]);
  });

  it("lists a missing changelog entry per commit, and blocks on it while changelog-sync is green", () => {
    const r = evaluate({ ...base, changelogHtml: page(feat.sha) });
    expect(keys(r, "blocking")).toEqual(["changelog:bbbbbbb"]);
    expect(r.report).toMatch(/BLOCKING changelog:bbbbbbb: no entry on yoke\.is\/changelog for "Voice: hold filler \(#43\)"/);
  });

  it("counts a commit changelog-sync judged not user-facing as handled, with no waiver", () => {
    const r = evaluate({ ...base, changelogHtml: page(feat.sha), changelogHandled: new Set([fix.sha]) });
    expect(r.gaps).toEqual([]);
    expect(r.blocked).toBe(false);
    expect(r.report).toMatch(/Judged not user-facing by changelog-sync \(1\):\n  bbbbbbb Voice: hold filler \(#43\)/);
    // A skip covers only its own commit.
    expect(keys(evaluate({ ...base, changelogHtml: "", changelogHandled: new Set([fix.sha]) }), "blocking")).toEqual(["changelog:aaaaaaa"]);
  });

  it("only warns about changelog entries while changelog-sync's last run failed", () => {
    const r = evaluate({ ...base, changelogHtml: "", changelogStrict: false });
    expect(r.blocked).toBe(false);
    expect(keys(r, "warning")).toEqual(["changelog:aaaaaaa", "changelog:bbbbbbb"]);
    expect(r.report).toMatch(/Changelog: WARNING ONLY/);
  });

  it("a warning changelog doesn't soften a docs gap", () => {
    expect(evaluate({ ...base, docsCommits: [], changelogStrict: false }).blocked).toBe(true);
  });

  it("a waiver with a reason clears exactly its gap and puts the reason in the report", () => {
    const waivers = parseWaivers(["docs=Internal fixes only; nothing a reader of the docs would see"]);
    const r = evaluate({ ...base, docsCommits: [], featuresCommits: [], waivers });
    expect(keys(r, "waived")).toEqual(["docs"]);
    expect(keys(r, "blocking")).toEqual(["features"]);
    expect(r.report).toMatch(/WAIVED {3}docs: .*Reason: Internal fixes only; nothing a reader of the docs would see/);
    const both = evaluate({ ...base, docsCommits: [], featuresCommits: [], waivers: parseWaivers(["docs=x", "features=y", "changelog:zzzzzzz=z"]) });
    expect(both.blocked).toBe(false);
    expect(both.report).toMatch(/unused waiver changelog:zzzzzzz/);
  });

  it("skips the Features check until the page exists", () => {
    const r = evaluate({ ...base, featuresExists: false, featuresCommits: [] });
    expect(r.blocked).toBe(false);
    expect(r.report).toMatch(/Features page: NOT CHECKED: yoke\.is doesn't have public\/features\.html yet/);
  });

  it("has nothing to ask of a release with only chores and the version bump", () => {
    const r = evaluate({ ...base, commits: [chore, bump], docsCommits: [], featuresCommits: [], changelogHtml: "" });
    expect([r.blocked, r.gaps]).toEqual([false, []]);
    expect(r.report).toMatch(/User-visible commits \(0\):\n {2}none\n\nNothing for the docs, the Features page or the changelog to catch up with\./);
    expect(r.report).not.toMatch(/NOT CHECKED|WARNING ONLY/);
    expect(evaluate({ since: "v0.1.6", commits: [chore], waivers: parseWaivers(["docs=typo"]) }).report).toMatch(/unused waiver docs/);
    // A release of chores doesn't read the docs page, so its version line isn't checked.
    expect(evaluate({ since: "v0.1.6", release: "0.1.7", docsRelease: "0.1.3", commits: [chore] }).blocked).toBe(false);
  });
});

describe("new features in the release notes", () => {
  const zoom = "- **Zoom in on a picture.** Pinch on a trackpad.";
  const underFixes = `# Yoke v0.1.7\n\n## What's new\n\n### Fixes\n\n${zoom}\n- **Dragging works.** It didn't.\n`;
  const pictured = `# Yoke v0.1.7\n\n## What's new\n\n### Pictures\n\n${zoom} <!-- demo:zoom -->\n\n### Fixes\n\n- **Dragging works.** It didn't.\n`;
  // The page's own markup: a type button without an id, then each entry with both.
  const entry = (sha, type) => `<button class="cl-type" data-type="feature"></button><li class="cl-entry" id="${sha.slice(0, 7)}-a-title" data-type="${type}" data-cats="chat">`;
  const changelogHtml = entry(feat.sha, "feature") + entry(fix.sha, "bug_fix");
  const facts = { ...base, changelogHtml, changeTypes: readChangeTypes(changelogHtml) };

  it("blocks a release whose only new feature is listed under Fixes, naming the change", () => {
    const r = evaluate({ ...facts, notes: underFixes });
    expect(keys(r, "blocking")).toEqual(["feature-notes"]);
    expect(r.report).toContain("Labelled Feature on yoke.is/changelog (1); features the release notes picture: 0\n  aaaaaaa Board: drag cards (#42)\n");
    expect(r.report).toMatch(/BLOCKING feature-notes: the notes for v0\.1\.7 picture fewer features than the changelog labels Feature \(listed above\)\. A new feature goes under its own heading with a picture, never under Fixes, also in a same-day release\./);
  });

  it("passes once the feature has its own heading and picture, and not with the heading alone", () => {
    const passed = evaluate({ ...facts, notes: pictured });
    expect(passed.gaps).toEqual([]);
    expect(passed.report).toContain("features the release notes picture: 1 (zoom)\n");
    expect(keys(evaluate({ ...facts, notes: pictured.replace(" <!-- demo:zoom -->", "") }), "blocking")).toEqual(["feature-notes"]);
  });

  it("asks for a picture for each feature, not one for them all", () => {
    const both = readChangeTypes(entry(feat.sha, "feature") + entry(fix.sha, "feature"));
    expect(keys(evaluate({ ...facts, changeTypes: both, notes: pictured }), "blocking")).toEqual(["feature-notes"]);
  });

  it("lets a release of fixes and improvements go without pictures", () => {
    const none = readChangeTypes(entry(feat.sha, "enhancement") + entry(fix.sha, "bug_fix"));
    expect(evaluate({ ...facts, changeTypes: none, notes: underFixes }).gaps).toEqual([]);
  });

  it("counts only this release's changes", () => {
    const older = readChangeTypes(changelogHtml + entry("9".repeat(40), "feature"));
    expect(evaluate({ ...facts, changeTypes: older, notes: pictured }).gaps).toEqual([]);
  });

  it("is waived with a reason, and blocks also when there are no notes or changelog-sync failed", () => {
    const waived = evaluate({ ...facts, notes: underFixes, waivers: parseWaivers(["feature-notes=aaaaaaa can't be reached in this release"]) });
    expect([waived.blocked, keys(waived, "waived")]).toEqual([false, ["feature-notes"]]);
    expect(waived.report).toMatch(/WAIVED {3}feature-notes: .*Reason: aaaaaaa can't be reached in this release/);
    const r = evaluate({ ...facts, notes: null, changelogStrict: false });
    expect(keys(r, "blocking")).toEqual(["feature-notes"]);
    expect(r.report).toMatch(/v0\.1\.7 has no release notes, and has changes labelled Feature/);
  });

  it("checks the notes alone, and says how many changes have no label yet", () => {
    const early = { since: "v0.1.6", release: "0.1.7", commits: [feat, fix, chore], changeTypes: readChangeTypes(entry(feat.sha, "feature")) };
    const r = evaluateNotes({ ...early, notes: underFixes });
    expect([r.blocked, keys(r)]).toEqual([true, ["feature-notes"]]);
    expect(r.report).toContain("User-visible commits with no changelog entry, so no label: 1\n");
    expect(evaluateNotes({ ...early, notes: pictured }).blocked).toBe(false);
    expect(evaluateNotes({ ...early, notes: underFixes, waivers: parseWaivers(["feature-notes=not new"]) }).blocked).toBe(false);
  });

  it("reads the release's own notes, the file it is given instead, or null when the release has none", () => {
    expect(readNotes("", "0.1.40")).toMatch(/^# Yoke v0\.1\.40\n/);
    expect(readNotes("", "0.0.0")).toBe(null);
    const dir = mkdtempSync(join(tmpdir(), "yoke-gate-notes-"));
    try {
      writeFileSync(join(dir, "notes.md"), underFixes);
      expect(readNotes(join(dir, "notes.md"), "0.1.40")).toBe(underFixes);
      expect(() => readNotes(join(dir, "missing.md"), "0.1.40")).toThrow(/ENOENT/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("refuses a changelog page that names no kinds, instead of reading it as no features", () => {
    expect(() => readChangeTypes(page(feat.sha))).toThrow(/no entry says what kind of change it is/);
    expect(() => readChangeTypes('<button class="cl-type" data-type="feature">')).toThrow(/no entry says/);
  });
});

describe("parseWaivers", () => {
  it("needs a key and a reason", () => {
    expect(() => parseWaivers(["docs"])).toThrow(/KEY=REASON/);
    expect(() => parseWaivers(["docs=  "])).toThrow(/KEY=REASON/);
    expect(() => parseWaivers(["=why"])).toThrow(/KEY=REASON/);
    expect(parseWaivers(["features=a=b"]).get("features")).toBe("a=b");
  });
});

describe("readRange", () => {
  it("reads sha, subject and files from git log", () => {
    const raw = `\x1e${"a".repeat(40)}\x1fBoard: drag (#42)\x1f\n\nsrc/board.ts\nsrc/x.ts\n\x1e${"b".repeat(40)}\x1fCI: cache\x1f\n\n.github/ci.yml\n`;
    let args;
    const list = readRange((a) => { args = a; return raw; }, "v0.1.6..HEAD");
    expect(args.at(-1)).toBe("v0.1.6..HEAD");
    expect(list).toEqual([
      { sha: "a".repeat(40), subject: "Board: drag (#42)", files: ["src/board.ts", "src/x.ts"] },
      { sha: "b".repeat(40), subject: "CI: cache", files: [".github/ci.yml"] },
    ]);
  });
});

describe("checkChangelogPage", () => {
  it("passes a page with entries and refuses one whose markup the gate can't read", () => {
    expect(checkChangelogPage(page("a".repeat(40)))).toContain("aaaaaaa");
    expect(() => checkChangelogPage("<html><p>No entries yet.</p></html>")).toThrow(/format this gate reads/);
    expect(() => checkChangelogPage('<article class="entry" data-sha="aaaaaaa">')).toThrow(/format this gate reads/);
    expect(() => checkChangelogPage('<span id="deadbeef1">')).toThrow(/format this gate reads/);
    // Whatever the check accepts, evaluate can find: other markup with the same id still works.
    const variant = `<div data-x="1" class="cl-entry is-new" id="${feat.sha.slice(0, 7)}-t">`;
    expect(evaluate({ ...base, commits: [feat], changelogHtml: checkChangelogPage(variant) }).gaps).toEqual([]);
  });
});

describe("readChangelog", () => {
  const [e, f, g] = ["e", "f", "9"].map((c) => c.repeat(40));
  const site = (pages, rest = () => ({ status: 404, body: "" })) => {
    const asked = [];
    const get = async (path) => { asked.push(path); return path in pages ? { status: 200, body: pages[path] } : rest(path); };
    return { asked, get };
  };
  const three = { "/changelog": page(e, f), "/changelog?page=2": page(g), "/changelog?page=3": page(fix.sha) };

  it("reads every page, so an entry past the first is an entry and not a skip", async () => {
    // Past the last page the site shows the last page again.
    const { asked, get } = site(three, () => ({ status: 200, body: page(fix.sha) }));
    const changelogHtml = await readChangelog(get);
    expect(asked).toEqual(["/changelog", "/changelog?page=2", "/changelog?page=3", "/changelog?page=4"]);
    const r = evaluate({ ...base, commits: [fix], changelogHtml, changelogHandled: new Set([fix.sha]) });
    expect(r.gaps).toEqual([]);
    expect(r.report).not.toContain("Judged not user-facing");
  });

  it("ends at a page sent back to one already read, and reads on past a page with one entry seen before", async () => {
    const back = site(three, () => ({ status: 200, body: three["/changelog"] }));
    await readChangelog(back.get);
    expect(back.asked.at(-1)).toBe("/changelog?page=4");
    // An entry that moved down a page while it was read shows on two pages; the new one beside it counts.
    const mixed = site({ "/changelog": page(e, f), "/changelog?page=2": page(f, fix.sha) }, () => ({ status: 200, body: page(fix.sha) }));
    const html = await readChangelog(mixed.get);
    expect(mixed.asked).toEqual(["/changelog", "/changelog?page=2", "/changelog?page=3"]);
    expect(html).toContain(`id="${fix.sha.slice(0, 7)}`);
  });

  it("refuses a page that doesn't answer or can't be read, and a list that never ends", async () => {
    await expect(readChangelog(site({ "/changelog": page(feat.sha) }).get)).rejects.toThrow("https://yoke.is/changelog?page=2: HTTP 404");
    await expect(readChangelog(site({ "/changelog": "<p>No entries yet.</p>" }).get)).rejects.toThrow(/format this gate reads/);
    // A later page without entries (an error or challenge page served with 200) is not the end.
    const challenge = site(three, () => ({ status: 200, body: '<p>Checking your browser</p><div data-id="aaaaaaa-x">' }));
    await expect(readChangelog(challenge.get)).rejects.toThrow("https://yoke.is/changelog?page=4: no entries in the format this gate reads");
    const endless = async (path) => ({ status: 200, body: page((Number(path.split("=")[1] ?? 1)).toString(16).padEnd(40, "0")) });
    await expect(readChangelog(endless, 3)).rejects.toThrow("https://yoke.is/changelog: more than 3 pages");
  });
});

describe("readHandled", () => {
  it("reads the full shas yoke.is lists as handled", () => {
    expect(readHandled({ shas: [feat.sha, fix.sha.toUpperCase()] })).toEqual(new Set([feat.sha, fix.sha]));
    expect(readHandled({ shas: [] })).toEqual(new Set());
  });
  it("refuses a list it can't trust instead of reading it as empty", () => {
    expect(() => readHandled({})).toThrow(/handled\.json/);
    expect(() => readHandled({ shas: "aaaaaaa" })).toThrow(/handled\.json/);
    expect(() => readHandled({ shas: ["aaaaaaa"] })).toThrow(/handled\.json/);
    expect(() => readHandled(null)).toThrow(/handled\.json/);
  });
});

describe("production switches", () => {
  const relayCommit = { sha: "e".repeat(40), subject: "Make yoke.is the default relay (#1349)" };
  const clerkVar = { name: "YOKE_CLERK_ISSUER", updatedAt: "2026-12-17T06:39:35Z" };

  it("blocks until someone checks a relay or sign-in change against the release's scope", () => {
    const r = evaluate({ ...base, relay: "https://yoke.is", switchCommits: [relayCommit], switchVars: [clerkVar] });
    expect(keys(r, "blocking")).toEqual(["switches"]);
    expect(r.report).toMatch(/Production switches changed since v0\.1\.6 \(2\):\n {2}Relay compiled in: https:\/\/yoke\.is\n {2}eeeeeee Make yoke\.is the default relay \(#1349\)\n {2}repository variable YOKE_CLERK_ISSUER updated 2026-12-17T06:39:35Z/);
    expect(r.report).toMatch(/BLOCKING switches: .*--waive switches="in scope: what you checked"/);
    const waived = evaluate({ ...base, switchCommits: [relayCommit], waivers: parseWaivers(["switches=in scope: production relay ships in v0.1.7"]) });
    expect([waived.blocked, keys(waived, "waived")]).toEqual([false, ["switches"]]);
  });

  it("blocks a release of chores too, and lets one with no switch change pass", () => {
    const chores = { since: "v0.1.6", commits: [chore, bump], relay: "https://yoke.is" };
    const r = evaluate({ ...chores, switchVars: [clerkVar] });
    expect(r.blocked).toBe(true);
    expect(r.report).toMatch(/repository variable YOKE_CLERK_ISSUER updated/);
    expect(r.report).toMatch(/RELEASE BLOCKED/);
    const quiet = evaluate(chores);
    expect([quiet.blocked, quiet.gaps]).toEqual([false, []]);
    expect(quiet.report).toMatch(/Production switches changed since v0\.1\.6 \(0\):\n {2}Relay compiled in: https:\/\/yoke\.is\n/);
    expect(evaluate({ ...base, relay: "https://yoke.is" }).blocked).toBe(false);
  });

  it("finds the switch commits with git, once each, oldest first", () => {
    const calls = [];
    const git = (args) => {
      calls.push(args);
      if (args.includes("^pub const (DEFAULT|PRODUCTION|STAGING)_RELAY")) return `${"b".repeat(40)}\x1f2026-12-17T01:00:00Z\x1fRelay\n`;
      if (args.includes("YOKE_CLERK_")) return `${"a".repeat(40)}\x1f2026-12-16T01:00:00Z\x1fClerk\n${"b".repeat(40)}\x1f2026-12-17T01:00:00Z\x1fRelay\n`;
      return "";
    };
    expect(readSwitchCommits(git, "v0.1.6..HEAD")).toEqual([{ sha: "a".repeat(40), subject: "Clerk" }, { sha: "b".repeat(40), subject: "Relay" }]);
    expect(calls.map((a) => a.slice(a.indexOf("v0.1.6..HEAD")))).toEqual([
      ["v0.1.6..HEAD", "--", "src-tauri/src/relay.rs"],
      ["v0.1.6..HEAD", "--", ".github/workflows/release.yml", "scripts/release-local.sh"],
      ["v0.1.6..HEAD", "--", "src-tauri/src/auth.rs"],
    ]);
  });

  it("reads the relay this source compiles in", () => {
    expect(compiledRelay(readFileSync(new URL("../../src-tauri/src/relay.rs", import.meta.url), "utf8"))).toMatch(/^https:\/\//);
    expect(compiledRelay('pub const PRODUCTION_RELAY: &str = "https://yoke.is";\npub const DEFAULT_RELAY: &str = PRODUCTION_RELAY;')).toBe("https://yoke.is");
    expect(compiledRelay('pub const DEFAULT_RELAY: &str = "https://relay-staging.yoke.is";')).toBe("https://relay-staging.yoke.is");
    expect(compiledRelay("no relay here")).toBe(null);
  });
});

describe("relay routes", () => {
  const site = (path) => path.startsWith("/api/") ? { status: 404, body: '{"ok":false,"error":"not_found"}' } : { status: 404, body: "" };
  const unknownId = { status: 404, body: '{"error":"not_found"}' };
  const live = { "/api/account": { status: 401, body: '{"error":"unauthorized"}' }, "/s/release-gate": unknownId, "/api/orgs/release-gate": unknownId };
  const get = async (path) => live[path] ?? site(path);

  it("reads the production routes, and not staging's or a commented one", () => {
    expect(relayRoutes('routes = [{ pattern = "relay-staging.yoke.is", custom_domain = true }]\n  # { pattern = "yoke.is/old" }\n  { pattern = "yoke.is/s/*", zone_name = "yoke.is" },\n')).toEqual(["/s/*"]);
    expect(relayRoutes(readFileSync(new URL("../../relay/wrangler.toml", import.meta.url), "utf8"))).toEqual(expect.arrayContaining(["/api/account", "/api/rooms*", "/sign-in*"]));
    expect(() => relayRoutes("")).toThrow(/format this gate reads/);
  });

  it("names the routes the site answers, and not the relay's own 404s", async () => {
    expect(await missingRelayRoutes(["/api/account", "/s/*", "/api/orgs/*"], get)).toEqual([]);
    expect(await missingRelayRoutes(["/api/account", "/api/account/projects", "/s/*", "/preview/*"], get)).toEqual(["/api/account/projects", "/preview/*"]);
  });

  // The relay gives a message link without two real ids a bare 404, as the site does for any path.
  it("knows a live message link route from one production lacks", async () => {
    const relay = async (path) => {
      if (!path.startsWith("/m/")) return get(path);
      const page = messageLinkPage(path.slice(3), null);
      return { status: page.status, body: await page.text() };
    };
    expect(await relay("/m/release-gate")).toEqual(site("/m/release-gate"));
    expect(await missingRelayRoutes(["/m/*", "/s/*"], relay)).toEqual([]);
    expect(await missingRelayRoutes(["/m/*", "/s/*"], get)).toEqual(["/m/*"]);
  });

  it("refuses an answer that settles nothing", async () => {
    await expect(missingRelayRoutes(["/api/account"], async (p) => p === "/api/account" ? { status: 503, body: "" } : site(p))).rejects.toThrow("/api/account: HTTP 503");
    await expect(missingRelayRoutes(["/api/account"], async () => ({ status: 200, body: "hi" }))).rejects.toThrow(/expected the site's 404, got HTTP 200/);
    await expect(missingRelayRoutes(["/api/account"], async (p) => ({ status: 404, body: `no ${p}` }))).rejects.toThrow(/differs from path to path/);
  });

  it("blocks the release until the relay is deployed or the gap is waived", () => {
    const r = evaluate({ ...base, missingRoutes: ["/api/account/projects"] });
    expect([r.blocked, keys(r, "blocking")]).toEqual([true, ["relay-routes"]]);
    expect(r.report).toMatch(/BLOCKING relay-routes: the relay live on yoke\.is lacks \/api\/account\/projects\. Deploy the relay to production first/);
    expect(evaluate({ ...base, missingRoutes: ["/x"], waivers: parseWaivers(["relay-routes=the app doesn't call it yet"]) }).blocked).toBe(false);
  });
});

describe("readDeployed", () => {
  const answer = (status, body) => async (path) => { expect(path).toBe("/deployed-sha.txt"); return { status, body }; };
  it("reads the one full sha yoke.is names, and refuses anything else", async () => {
    expect(await readDeployed(answer(200, "eaace7bff50292ba823606e8fc21776985fcd490\n"))).toBe("eaace7bff50292ba823606e8fc21776985fcd490");
    await expect(readDeployed(answer(404, ""))).rejects.toThrow("https://yoke.is/deployed-sha.txt: HTTP 404");
    for (const body of ["", "eaace7b\n", "main", "<html></html>"]) await expect(readDeployed(answer(200, body))).rejects.toThrow(/deployed-sha\.txt: not a full commit sha/);
  });
});

describe("readSiteMain", () => {
  const live = "1".repeat(40), main = "2".repeat(40);
  const gh = (compare, at = main) => ([, path]) => {
    if (path === "repos/yoke-is/yoke-website/commits/main") return `${at}\n`;
    expect(path).toBe("repos/yoke-is/yoke-website/compare/1111111111111111111111111111111111111111...2222222222222222222222222222222222222222");
    return compare();
  };
  it("gives main's commit when yoke.is serves it, or when main is ahead of what yoke.is serves", () => {
    expect(readSiteMain(gh(() => { throw new Error("nothing to compare"); }, live), live)).toBe("1111111111111111111111111111111111111111");
    expect(readSiteMain(gh(() => "ahead\n"), live)).toBe("2222222222222222222222222222222222222222");
  });
  it("refuses, naming both commits, when main isn't ahead or the two can't be compared", () => {
    const both = "yoke.is serves yoke-is/yoke-website at 1111111111111111111111111111111111111111, and its main is at 2222222222222222222222222222222222222222: ";
    for (const status of ["diverged", "behind", "", "null"]) expect(() => readSiteMain(gh(() => `${status}\n`), live)).toThrow(`${both}main must be ahead of what is deployed, but GitHub says it is "${status}"`);
    expect(() => readSiteMain(gh(() => { throw Object.assign(new Error("failed"), { stderr: "gh: Not Found (HTTP 404)\n" }); }), live)).toThrow(`${both}could not compare them: gh: Not Found (HTTP 404)`);
  });
});

describe("readSiteCommits", () => {
  it("reads yoke-website at the commit it is given, and skips the commit that copied the site in", () => {
    const asked = [];
    const gh = (args) => {
      asked.push(args.find((a) => a.startsWith("repos/")));
      // gh's --jq output: sha7, how many parents, committer date, subject.
      return args.some((a) => a.includes("path=public%2Fdocs"))
        ? "24893411 1 2026-12-22T01:00:56Z Docs and Features page for v0.1.30 (#10)\nc7212f7 0 2026-12-21T16:29:33Z yoke.is website, public copy\n"
        : "c7212f7 0 2026-12-21T16:29:33Z yoke.is website, public copy\n";
    };
    expect(readSiteCommits(gh, "e".repeat(40), "2026-12-21T00:00:00Z", ["public/docs"])).toEqual(["24893411 Docs and Features page for v0.1.30 (#10)"]);
    expect(readSiteCommits(gh, "e".repeat(40), "2026-12-21T00:00:00Z", ["public/features.html"])).toEqual([]);
    expect(asked).toEqual([
      "repos/yoke-is/yoke-website/commits?sha=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee&since=2026-12-21T00%3A00%3A00Z&path=public%2Fdocs&per_page=100",
      "repos/yoke-is/yoke-website/commits?sha=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee&since=2026-12-21T00%3A00%3A00Z&path=public%2Ffeatures.html&per_page=100",
    ]);
  });
});

describe("pull requests a release needs", () => {
  const line = "Release needs this with yoke-is/yoke#3096";
  const app = "yoke-is/yoke", site = "yoke-is/yoke-website", key = "needs:yoke-is/yoke#3221";
  // As GitHub gave them on 2026-12-29, with the line added to the two that wait.
  const usage = { repo: app, number: 3096, open: false, mergedAt: "2026-12-29T08:20:25Z", sha: "8666b00631ce137cf454e1855a0e9aa60a2c3804", author: "drodio", text: "" };
  const off = { repo: app, number: 3221, open: true, mergedAt: null, sha: "e".repeat(40), author: "drodio", text: `Turning it off can fail to save.\r\n\r\n${line}\r\n` };
  const privacy = { ...off, repo: site, number: 85, sha: "f".repeat(40) };
  const merged = { open: false, mergedAt: "2026-12-30T00:00:00Z" };
  const needs = (pulls, { head = "2026-12-29T08:22:00Z", inside = [usage.sha], live = [] } = {}) => releaseNeeds({
    pulls, head, released: (sha) => inside.includes(sha), live: async (sha) => live.includes(sha), writes: (repo, who) => who === "drodio" });
  const gate = async (...args) => evaluate({ ...base, needs: await needs(...args) });

  it("blocks v0.1.53 on #3221 and yoke-website#85, a release of chores too, until each is waived", async () => {
    const r = await gate([usage, off, privacy]);
    expect(keys(r, "blocking")).toEqual([key, "needs:yoke-is/yoke-website#85"]);
    expect(r.report).toContain(`BLOCKING ${key}: yoke-is/yoke#3096 is in the release and must ship with yoke-is/yoke#3221; it is still open. Ship yoke-is/yoke#3221 first`);
    const chores = { since: "v0.1.6", commits: [chore], needs: await needs([usage, off]) };
    expect(evaluate(chores).blocked).toBe(true);
    expect(evaluate({ ...chores, waivers: parseWaivers([`${key}=the build has no address to send to`]) }).blocked).toBe(false);
  });

  it("passes while the named one isn't in the release, and blocks on after it shipped, by date when its commit was rewritten", async () => {
    // The merge queue makes a commit before it merges it.
    expect(await needs([usage, off], { head: "2026-12-29T08:00:00Z" })).toHaveLength(1);
    expect(await needs([{ ...usage, open: true, mergedAt: null }, off])).toEqual([]);
    expect(await needs([usage, off], { head: "2026-12-29T08:00:00Z", inside: [] })).toEqual([]);
    expect(await needs([usage, off], { head: "2027-02-01T00:00:00Z", inside: [] })).toHaveLength(1);
  });

  it("passes once the waiting one is in the commit being released, or live on yoke.is, and not merely merged", async () => {
    const pulls = [usage, { ...off, ...merged }, { ...privacy, ...merged }];
    const r = await gate(pulls);
    expect(keys(r, "blocking")).toHaveLength(2);
    expect(r.report).toMatch(/merged, but not in the commit being released\.[^]*merged, but not live on yoke\.is\./);
    expect(await needs(pulls, { inside: [usage.sha, off.sha], live: [privacy.sha] })).toEqual([]);
  });

  it("reports one closed without merging, and one whose author can't write to the repository, without blocking", async () => {
    const closed = await gate([usage, { ...off, open: false }]);
    expect([closed.blocked, keys(closed, "warning")]).toEqual([false, [key]]);
    expect(closed.report).toContain("closed without merging");
    const stranger = await gate([usage, { ...off, author: "someone" }]);
    expect([stranger.blocked, keys(stranger, "warning")]).toEqual([false, [key]]);
    expect(await needs([usage, { ...off, author: "someone", open: false }])).toEqual([]);
  });

  it("blocks on a line naming itself, an unknown number or another repository, without repeating its text", async () => {
    for (const bad of ["yoke-is/yoke#3221", "yoke-is/yoke#999999", "yoke-is/yoke-website#3096", "\u001b[2J$(id)"]) {
      const r = await gate([usage, { ...off, text: `Release needs this with ${bad}` }]);
      expect(keys(r, "blocking")).toEqual([key]);
      expect(r.report).toContain("names no other pull request of yoke-is/yoke; it is still open");
      expect(r.report).not.toContain("$(id)");
    }
    // The same number in the other repository is another pull request, and one good line isn't hidden by a bad one.
    expect((await needs([usage, { ...privacy, number: 3096 }]))[0].what).not.toContain("names no other");
    expect((await needs([usage, { ...off, text: `${line}\n${line}9999` }]))[0].what).toMatch(/#3096 is in the release.*names no other/);
  });

  it("reads each line of its own, and none in a quote, a code block or a comment", () => {
    expect(neededWith(`${line}\ntext\n  release needs this with yoke-is/yoke#12  \n- Release needs this with #7`)).toEqual([3096, 12, null]);
    for (const text of [`> ${line}`, `    ${line}`, `\`${line}\``, `Say: ${line}`, `\`\`\`sh\n~~~\n${line}\n\`\`\``, `~~~\n${line}\n~~~`, `\`\`\`\n\`\`\`js\n${line}\n\`\`\``, `<!-- ${line} -->`, `<!--\n\n${line}\n-->`, `a <!-- b\n${line}\n-->`]) expect(neededWith(text), text).toEqual([]);
    // What only looks like a code block or a comment doesn't hide the line below it.
    for (const text of ["```\nx\n```", "- ```sh\n  x\n  ```", "```a``` b", "Hides `<!--` marks", "a <!-- b\n", "<!-- a -->"]) expect(neededWith(`${text}\n${line}`), text).toEqual([3096]);
    // Anyone can write a text that is slow to read or, as a pattern, too long.
    expect(neededWith(`${"~".repeat(32000)}\n${"~".repeat(32000)}\n${"`".repeat(65000)}x\`\n${line}`)).toEqual([3096]);
  });

  it("reads the line however it is spaced or marked up, and blocks on it only for an author who can write", async () => {
    const forms = ["Release  needs this with yoke-is/yoke#3096", "Release needs\u00a0this\twith yoke-is/yoke#3096", `**${line}**`, `_${line}_`, "**Release needs this with** yoke-is/yoke#3096",
      `1. ${line}`, `2) ${line}`, `- [ ] ${line}`, `* [x] **${line}**`, `## ${line}`];
    for (const text of forms) {
      expect(neededWith(text), text).toEqual([3096]);
      expect((await gate([usage, { ...off, text }])).blocked, text).toBe(true);
      expect((await gate([usage, { ...off, text, author: "someone" }])).blocked, text).toBe(false);
    }
    for (const text of [`- > ${line}`, `    **${line}**`, `-     ${line}`, `\`\`\`\n- [ ] ${line}\n\`\`\``, `~~${line}~~`, "Release needs this without yoke-is/yoke#3096"]) expect(neededWith(text), text).toEqual([]);
    // Each as long as GitHub takes, and read at once.
    const began = performance.now();
    for (const [text, found] of [["- ".repeat(32000), []], ["1. [ ] ".repeat(9000), []], ["*_".repeat(32000), []], [`Release${" ".repeat(65000)}x`, []],
      [`Release needs this with${" *".repeat(32000)}x`, [null]], [`${line}${" _".repeat(32000)}x`, [null]]]) expect(neededWith(text)).toEqual(found);
    expect(performance.now() - began).toBeLessThan(1000);
  });

  it("gives a long list of pull requests time, and says what to do when that runs out", () => {
    let limit;
    expect(() => readPulls((args, ms) => { limit = ms; throw Object.assign(new Error("spawnSync gh ETIMEDOUT"), { code: "ETIMEDOUT" }); }, app))
      .toThrow(/^reading the pull requests of yoke-is\/yoke took over 5 minutes\. No --waive skips this: .*raise PULLS_MS/);
    // Three times as many as on 2026-12-29 take about 51 s.
    expect(limit).toBeGreaterThanOrEqual(3 * 51_000);
    // What came before the limit isn't used.
    expect(() => run(process.execPath, ["-e", "console.log('{}'); setTimeout(() => {}, 20000)"], 500)).toThrow("ETIMEDOUT");
  });

  it("reads every page of each repository, and refuses a list it can't read or an empty one", () => {
    let asked;
    const row = { number: 85, open: true, mergedAt: null, sha: "f", author: "drodio", text: "a\nb" };
    expect(readPulls((args) => { asked = args; return `${JSON.stringify(row)}\n${JSON.stringify({ ...row, number: 84 })}\n`; }, site).map((p) => `${p.repo}#${p.number}`)).toEqual([`${site}#85`, `${site}#84`]);
    expect(asked.slice(0, 3)).toEqual(["api", "--paginate", "repos/yoke-is/yoke-website/pulls?state=all&per_page=100"]);
    expect(() => readPulls(() => { throw new Error("HTTP 502"); }, app)).toThrow("HTTP 502");
    expect(() => readPulls(() => "", app)).toThrow("yoke-is/yoke: GitHub listed no pull requests");
  });

  it("asks GitHub who can write, and whether yoke.is has a commit", () => {
    const fails = (stderr) => () => { throw Object.assign(new Error("failed"), { stderr }); };
    expect(["admin\n", "write\n", "read\n", "none\n"].map((said) => canWrite(() => said, app, "x"))).toEqual([true, true, false, false]);
    expect([canWrite(fails("HTTP 404"), app, "gone"), canWrite(fails("unused"), app, null)]).toEqual([false, false]);
    expect(() => canWrite(fails("HTTP 403"), app, "x")).toThrow("could not check who can write to yoke-is/yoke: HTTP 403");
    expect(["ahead\n", "identical\n", "behind\n", "diverged\n"].map((said) => inSite(() => said, "a", "b"))).toEqual([true, true, false, false]);
  });
});
