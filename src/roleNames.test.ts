// The words people read for who is in a project: one Owner, who runs it, and Admins.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { roleName } from "./roleNames";

it("names the person who runs the project Owner, and the stored role 'owner' Admin", () => {
  expect(["host", "owner", "lead", "collaborator", "viewer"].map(roleName)).toEqual(["Owner", "Admin", "Team lead", "Collaborator", "Viewer"]);
  expect(roleName("auditor")).toBe("Auditor");
  expect(roleName("constructor")).toBe("Constructor");
});

/** A string or tag text that calls a person the host, or an Admin an Owner. */
const OLD = /["'`>][^"`<>]*(\b([Tt]he|project|project's) host\b(?! key)|\b[Aa]n Owner\b|\bOwners\b)/;
/** A role's name made from its stored value, where an Admin would read as an Owner. */
const CASED = /\b(role|access|r)(\[0\]|\.charAt\(0\))\.toUpperCase/;
/** Matches the core's own error text, which never shows. */
const MATCHED = '"only the host can update agent requests":';

it("never shows people the word host, or the stored role's name", () => {
  const files = execFileSync("git", ["ls-files", "src", "web", "relay/src", "src-tauri/src/risk.rs"], { encoding: "utf8" }).split("\n")
    .filter((f) => /\.(ts|js|mjs|html|rs)$/.test(f) && !/\.test\./.test(f) && f !== "src/roleNames.ts");
  expect(files.length).toBeGreaterThan(200);
  const found = files.flatMap((f) => readFileSync(f, "utf8").split("\n").flatMap((line, i) => {
    if (/^\s*(\/\/|\/?\*)/.test(line) || line.includes(MATCHED)) return [];
    const code = line.replace(/\s\/\/ .*$/, "").replace(/\/\*.*?\*\//g, "");
    return OLD.test(code) || CASED.test(code) ? [`${f}:${i + 1}: ${code.trim().slice(0, 160)}`] : [];
  }));
  expect(found, "say Owner for who runs the project and Admin for the stored role 'owner' (src/roleNames.ts)").toEqual([]);
});
