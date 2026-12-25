import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const dir = ".github/workflows";
const read = (file) => readFileSync(`${dir}/${file}`, "utf8");
const own = read("own-mac.yml");
const yaml = own.replace(/^\s*#.*\n/gm, "");

/** Whether the job runs: its condition uses only operators that mean the same in JavaScript. */
const runs = ({ variable, event = "pull_request", head = "yoke-is/yoke" }) =>
  new Function("vars", "github", `return ${yaml.match(/^ {4}if: (.+)$/m)[1]}`)(
    { YOKE_OWN_MAC_RUNNER: variable },
    { event_name: event, repository: "yoke-is/yoke", event: { pull_request: { head: { repo: { full_name: head } } } } },
  );

it("runs only when switched on, for a pull request from this repository", () => {
  expect(runs({ variable: "on" })).toBe(true);
  for (const variable of [undefined, "", "off", "true"]) expect(runs({ variable })).toBe(false);
  expect(runs({ variable: "on", head: "someone/yoke" })).toBe(false);
  expect(runs({ variable: "on", head: null })).toBe(false);
  expect(runs({ variable: "on", event: "merge_group" })).toBe(false);
});

it("starts on pull requests alone, with a read-only token it doesn't keep and no secrets", () => {
  expect(yaml).toMatch(/^on:\n {2}pull_request:\n\npermissions:\n {2}contents: read\n\n/m);
  expect(yaml.match(/permissions:/g)).toHaveLength(1);
  expect(yaml).toContain("persist-credentials: false");
  expect(yaml).not.toMatch(/secrets|github\.token|environment:/);
});

it("is the only workflow that uses our own Mac, and the required check doesn't wait for it", () => {
  const users = readdirSync(dir).filter((file) => /self-hosted|yoke-own-mac/.test(read(file)));
  expect(users).toEqual(["own-mac.yml"]);
  expect(yaml.match(/^ {4}runs-on: .*$/gm)).toEqual(["    runs-on: [self-hosted, macOS, yoke-own-mac]"]);
  expect(read("ci.yml")).not.toMatch(/own-mac/);
});
