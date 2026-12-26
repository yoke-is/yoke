import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const relay = fileURLToPath(new URL("..", import.meta.url));
const list = JSON.parse(readFileSync(join(relay, "secrets.json"), "utf8"));
const { scripts } = JSON.parse(readFileSync(join(relay, "package.json"), "utf8"));
const required = (where) => Object.keys(list).filter((name) => list[name].required.includes(where));

// A stand-in for wrangler: `secret list` answers what the test says, and a deploy only leaves a mark.
const dir = mkdtempSync(join(tmpdir(), "yoke-required-secrets-"));
after(() => rmSync(dir, { recursive: true }));
const deployed = join(dir, "deployed");
writeFileSync(join(dir, "wrangler"), `#!/bin/sh
case "$1 $2" in
  "secret list") [ "$4" = "$WANT_ENV" ] || { echo "asked about '$4'" >&2; exit 1; }; printf '%s' "$LISTED"; exit "$LIST_EXIT" ;;
  "deploy "*) printf '%s\\n' "$*" > "${deployed}" ;;
esac
`);
chmodSync(join(dir, "wrangler"), 0o755);

/** Runs package.json's own deploy command for `where`, as npm would, with the stand-in first in PATH. */
function deploy(where, listed, exit = 0) {
  rmSync(deployed, { force: true });
  const run = spawnSync("sh", ["-c", scripts[`deploy:${where}`]], {
    cwd: relay, encoding: "utf8",
    env: { ...process.env, PATH: [dir, dirname(process.execPath), process.env.PATH].join(delimiter), WANT_ENV: where === "production" ? "production" : "", LISTED: listed, LIST_EXIT: String(exit) },
  });
  return { code: run.status, err: run.stderr, deployed: existsSync(deployed) ? readFileSync(deployed, "utf8") : null };
}
const listing = (names) => JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));

for (const where of ["staging", "production"]) {
  test(`${where} deploys when every required secret is set, whatever optional ones aren't`, () => {
    const run = deploy(where, listing(required(where)));
    assert.equal(run.code, 0, run.err);
    assert.match(run.deployed, where === "production" ? /^deploy --env production --var BUILD_COMMIT:/ : /^deploy --env= --var BUILD_COMMIT:/);
  });

  test(`${where} isn't deployed without a required secret, and the error names only that one`, () => {
    const run = deploy(where, listing(required(where).filter((name) => name !== "SIGNUP_MAILBOX_KEY")));
    assert.notEqual(run.code, 0);
    assert.equal(run.deployed, null);
    assert.deepEqual(run.err.match(/^  [A-Z_]+/gm), ["  SIGNUP_MAILBOX_KEY"]);
    assert.ok(run.err.includes(`cd "${relay}" && npx wrangler secret put NAME --env="${where === "production" ? where : ""}"`), run.err);
  });
}

test("nothing is deployed when the names can't be read", () => {
  const all = listing(required("production"));
  for (const [listed, exit] of [["", 0], ["not JSON", 0], ["{}", 0], ["null", 0], ["[{}]", 0], [all, 1]]) {
    const run = deploy("production", listed, exit);
    assert.notEqual(run.code, 0, listed);
    assert.equal(run.deployed, null, listed);
    assert.match(run.err, /couldn't read its Worker secrets' names/);
  }
});

test("run by itself from another folder, it asks about this relay and can find this relay's wrangler", () => {
  const asked = join(dir, "asked");
  mkdirSync(asked);
  writeFileSync(join(asked, "wrangler"), `#!/bin/sh\n{ pwd -P; echo "$PATH"; } > "${dir}/wrangler-asked"\nprintf '%s' "$LISTED"\n`);
  chmodSync(join(asked, "wrangler"), 0o755);
  const run = spawnSync(process.execPath, [join(relay, "scripts", "required-secrets.mjs"), "production"], {
    cwd: tmpdir(), encoding: "utf8", env: { PATH: [asked, "/bin", "/usr/bin"].join(delimiter), LISTED: listing(required("production")) },
  });
  assert.equal(run.status, 0, run.stderr);
  const [cwd, path] = readFileSync(join(dir, "wrangler-asked"), "utf8").split("\n");
  assert.equal(cwd, realpathSync(relay));
  assert.ok(path.split(delimiter).includes(join(relay, "node_modules", ".bin")));
});

test("secrets.json lists every key and token the relay's code reads", () => {
  const read = readdirSync(join(relay, "src")).filter((file) => file.endsWith(".ts"))
    .flatMap((file) => [...readFileSync(join(relay, "src", file), "utf8").matchAll(/\b([A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET))\??: *string/g)].map((m) => m[1]));
  assert.ok(read.includes("SIGNUP_MAILBOX_KEY"));
  assert.deepEqual([...new Set(read)].filter((name) => !(name in list)), []);
});

test("each entry names only the two relays and says what is lost without it", () => {
  for (const [name, { required: at, without }] of Object.entries(list)) {
    assert.ok(at.every((where) => ["staging", "production"].includes(where)), name);
    assert.ok(without, name);
  }
});
