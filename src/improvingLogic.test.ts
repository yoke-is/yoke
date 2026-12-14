import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { IMPROVE_CHECK, improvingMessage } from "./improvingLogic";

describe("improvingMessage", () => {
  it("asks for the improver and its schedule when turned on", () => {
    const m = improvingMessage({ name: "Site" }, true);
    expect(m).toContain("Keep improving is now on for Site");
    expect(m).toContain("cook named improver");
    expect(m).toContain("kitchen schedule add improve --every 1h --to improver --run '");
  });

  it("asks to remove both when turned off, keeping the beads", () => {
    const m = improvingMessage({ name: "Site" }, false);
    expect(m).toContain("Keep improving is now off for Site");
    expect(m).toContain("kitchen schedule rm improve");
    expect(m).toContain("Leave the existing retro beads");
    expect(m).not.toContain("schedule add");
  });

  it("quotes the check so the shell hands kitchen exactly IMPROVE_CHECK", () => {
    expect(IMPROVE_CHECK).not.toContain("'");
    const line = improvingMessage({ name: "Site" }, true).split("\n\n")[2].split("\n")[1];
    const args = execFileSync("sh", ["-c", `f() { printf '%s\\0' "$@"; }; ${line.replace(/^kitchen/, "f")}`], { encoding: "utf8" }).split("\0");
    expect(args[args.indexOf("--run") + 1]).toBe(IMPROVE_CHECK);
  });
});

describe("IMPROVE_CHECK", () => {
  const run = (ready: string, fails = false) => {
    const bd = `bd() { ${fails ? "echo boom >&2; return 1" : `[ "$6" = --json ] && printf '%s' '${ready}' || echo listed`}; }`;
    try {
      return { code: 0, out: execFileSync("sh", ["-c", `${bd}; ${IMPROVE_CHECK}`], { encoding: "utf8" }) };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      return { code: err.status, out: err.stdout };
    }
  };

  it("stays quiet with no ready retro bead", () => expect(run("[]")).toEqual({ code: 0, out: "" }));
  it("fails and lists them when one is ready", () => expect(run('[{"id":"x-1"}]')).toEqual({ code: 1, out: "listed\n" }));
  it("fails when bd fails", () => expect(run("", true).code).toBe(2));
});
