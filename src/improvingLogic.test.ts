import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { IMPROVE_CHECK, improveScheduleCommand, improvingMessage } from "./improvingLogic";

const site = { name: "Site", folder: "/work/it's here" };

describe("improvingMessage", () => {
  it("asks for the improver and its schedule when turned on", () => {
    const m = improvingMessage(site, true);
    expect(m).toContain("Keep improving is now on for Site");
    expect(m).toContain("cook named improver");
    expect(m).toContain("```sh\n" + improveScheduleCommand(site) + "\n```");
  });

  it("asks to remove both when turned off, keeping the beads", () => {
    const m = improvingMessage(site, false);
    expect(m).toContain("Keep improving is now off for Site");
    expect(m).toContain("kitchen schedule rm improve");
    expect(m).toContain("Leave the existing retro beads");
    expect(m).not.toContain("schedule add");
  });
});

describe("improveScheduleCommand", () => {
  it("hands kitchen the project's folder and exactly IMPROVE_CHECK", () => {
    const cmd = improveScheduleCommand(site);
    const args = execFileSync("sh", ["-c", `kitchen() { printf '%s\\0' "$@"; }; ${cmd}`], { encoding: "utf8" }).split("\0");
    expect(args.slice(0, 7)).toEqual(["schedule", "add", "improve", "--every", "1h", "--to", "improver"]);
    expect(args[args.indexOf("--cwd") + 1]).toBe(site.folder);
    expect(args[args.indexOf("--run") + 1]).toBe(IMPROVE_CHECK);
  });
});

describe("IMPROVE_CHECK", () => {
  /** Runs the check with a stub bd that prints `ready` for --json and "listed" otherwise. */
  const run = (ready: string, opts: { bdFails?: boolean; noJq?: boolean } = {}) => {
    const bd = opts.bdFails
      ? "bd() { echo boom >&2; return 1; }"
      : `bd() { case " $* " in *" --json "*) printf '%s' '${ready}';; *) echo listed;; esac; }`;
    const jq = opts.noJq ? "jq() { return 127; }" : "";
    try {
      return { code: 0, out: execFileSync("sh", ["-c", `${bd}; ${jq}\n${IMPROVE_CHECK}`], { encoding: "utf8" }) };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      return { code: err.status, out: err.stdout };
    }
  };

  it("stays quiet with no ready retro bead", () => expect(run("[]")).toEqual({ code: 0, out: "" }));
  it("fails and lists them when one is ready", () => expect(run('[{"id":"x-1"}]')).toEqual({ code: 1, out: "listed\n" }));
  it("fails apart when bd fails", () => expect(run("", { bdFails: true }).code).toBe(2));
  it("fails apart when jq can't read it, rather than waking the improver", () => expect(run("[]", { noJq: true }).code).toBe(2));
});
