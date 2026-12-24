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
/** Matches the core's own error text, or the words an answer is sent in; neither shows. */
const MATCHED = ['"only the host can update agent requests":', "replace(/^the host declined it/i, "];

/** Rust that writes only what agents read, where the host's say is what counts, and a test rig. */
const AGENTS = /src-tauri\/src\/(preamble|unblocker|reply_review|agent_transport|instructions|roundtrip)\.rs$|\/tests?(\/|\.rs$)|_tests?\.rs$/;
/** A log line, one inside a ticket to an agent, or words released apps match on. */
const LOG_OR_AGENT = /eprintln|const DECLINED_SENT|"yoke: |not the host|approval from the host|\(the host\)|"only the host can update|the host's merge threshold/;
/** Rust without its test modules, each message wrapped over lines joined on its first line. */
const rust = (text: string) => text
  .replace(/^#\[cfg\(test\)\]\n(?:#\[.*\n)*(?:pub(?:\(crate\))? )?mod \w+ \{\n[\s\S]*?^\}$/gm, (m) => m.replace(/[^\n]/g, ""))
  .replace(/(?:[^\n]*\\\n)+[^\n]*/g, (m) => m.replace(/\\\n\s*/g, "") + "\n".repeat(m.split("\n").length - 1));
const shown = (f: string) => (f.endsWith(".rs") ? rust(readFileSync(f, "utf8")) : readFileSync(f, "utf8"));

it("reads Rust past a test module, and a message wrapped over lines", () => {
  const text = 'a();\n#[cfg(test)]\nmod tests {\n    "the host";\n}\n"Ask \\\n    the host";\nb();';
  expect(rust(text).split("\n")).toEqual(["a();", "", "", "", "", '"Ask the host";', "", "b();"]);
});

it("never shows people the word host, or the stored role's name", () => {
  const files = execFileSync("git", ["ls-files", "src", "web", "relay/src", "src-tauri/src"], { encoding: "utf8" }).split("\n")
    .filter((f) => /\.(ts|js|mjs|html|rs)$/.test(f) && !/\.test\./.test(f) && f !== "src/roleNames.ts");
  expect(files.length).toBeGreaterThan(200);
  const found = files.filter((f) => !AGENTS.test(f)).flatMap((f) => shown(f).split("\n").flatMap((line, i) => {
    if (/^\s*(\/\/|\/?\*)/.test(line) || MATCHED.some((m) => line.includes(m)) || (f.endsWith(".rs") && LOG_OR_AGENT.test(line))) return [];
    const code = line.replace(/\s\/\/ .*$/, "").replace(/\/\*.*?\*\//g, "");
    return OLD.test(code) || CASED.test(code) ? [`${f}:${i + 1}: ${code.trim().slice(0, 160)}`] : [];
  }));
  expect(found, "say Owner for who runs the project and Admin for the stored role 'owner' (src/roleNames.ts)").toEqual([]);
});
