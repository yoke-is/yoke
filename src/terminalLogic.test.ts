import { describe, expect, it } from "vitest";
import type { Project } from "./logic";
import { afterClose, attachCommand, clampHeight, iconAction, isCommandBlock, pasteFor, startFolder, tabTitle } from "./terminalLogic";

const here: Project = { id: "A", name: "Yoke", folder: "/Users/me/yoke", kitchen: { host: "local", name: "yoke" } };
const there: Project = { id: "B", name: "Site", folder: "/Users/me/site", kitchen: { host: "imac", name: "site" } };

describe("terminal tabs", () => {
  it("start in the project's folder on this Mac, and at home for another Mac's project", () => {
    expect(startFolder(here)).toBe("/Users/me/yoke");
    expect(startFolder(there)).toBe("");
  });

  it("are named for the project, numbered from the second, and never claim another Mac", () => {
    expect(tabTitle(here, [])).toBe("Yoke");
    expect(tabTitle(here, [{ project: "A" }, { project: "B" }])).toBe("Yoke 2");
    expect(tabTitle(there, [])).toBe("This Mac");
  });
});

describe("the composer's terminal icon", () => {
  it("opens a first tab for a project that has none", () => {
    expect(iconAction(false, [], -1, "A")).toEqual({ kind: "open-new" });
    expect(iconAction(true, [{ project: "B" }], 0, "A")).toEqual({ kind: "open-new" });
  });

  it("hides the drawer when it already shows this project's tab", () => {
    expect(iconAction(true, [{ project: "A" }], 0, "A")).toEqual({ kind: "hide" });
  });

  it("shows this project's tab again rather than opening another", () => {
    expect(iconAction(false, [{ project: "A" }], 0, "A")).toEqual({ kind: "show", tab: 0 });
    expect(iconAction(true, [{ project: "A" }, { project: "B" }, { project: "A" }], 1, "A")).toEqual({ kind: "show", tab: 2 });
  });
});

describe("closing a tab", () => {
  it("shows its neighbour, keeps the shown tab when another closes, and leaves none at the end", () => {
    expect(afterClose(3, 1, 1)).toBe(1);
    expect(afterClose(3, 2, 2)).toBe(1);
    expect(afterClose(3, 2, 0)).toBe(1);
    expect(afterClose(3, 0, 2)).toBe(0);
    expect(afterClose(1, 0, 0)).toBe(-1);
  });
});

describe("drawer height", () => {
  it("stays between a usable minimum and room for the thread", () => {
    expect(clampHeight(50, 900)).toBe(120);
    expect(clampHeight(300, 900)).toBe(300);
    expect(clampHeight(2000, 900)).toBe(640);
  });
});

describe("Run in terminal", () => {
  it("offers itself on shell blocks and unlabelled ones, not on code in other languages", () => {
    for (const l of [undefined, "", "sh", "Bash", "zsh", "console"]) expect(isCommandBlock(l)).toBe(true);
    for (const l of ["ts", "json", "rust", "diff"]) expect(isCommandBlock(l)).toBe(false);
  });

  it("pastes the command without the newline that would run it", () => {
    expect(pasteFor("npm test\n\n", true)).toEqual({ ok: true, text: "npm test" });
    expect(pasteFor("npm test\r\n", false)).toEqual({ ok: true, text: "npm test" });
  });

  it("takes only the prompted lines when the block shows a command and its output", () => {
    expect(pasteFor("$ git status\nOn branch main\nnothing to commit", false)).toEqual({ ok: true, text: "git status" });
    expect(pasteFor("$ cd src\n$ ls", true)).toEqual({ ok: true, text: "cd src\nls" });
    // zsh's prompt, when the block has no $ one.
    expect(pasteFor("% cd src\n% ls\nREADME.md", true)).toEqual({ ok: true, text: "cd src\nls" });
    // Output that starts with % is output, not a prompt.
    expect(pasteFor("$ curl -O https://x.io/a\n  % Total    % Received", false)).toEqual({ ok: true, text: "curl -O https://x.io/a" });
  });

  it("keeps a prompted command's continuation lines", () => {
    expect(pasteFor("$ docker run \\\n    -p 80:80 img\nabc123", true)).toEqual({ ok: true, text: "docker run \\\n    -p 80:80 img" });
    expect(pasteFor("$ ls |\n  wc -l\n3", true)).toEqual({ ok: true, text: "ls |\n  wc -l" });
    // A backslash then a space escapes the space; it doesn't continue the line.
    expect(pasteFor("$ touch a\\ \noutput", true)).toEqual({ ok: true, text: "touch a\\ " });
    expect(pasteFor("touch a\\   ", false)).toEqual({ ok: true, text: "touch a\\ " });
    // Two backslashes escape each other, not the space.
    expect(pasteFor("echo a\\\\ ", false)).toEqual({ ok: true, text: "echo a\\\\" });
    // Three: the first two escape each other, the third escapes the space (or tab).
    expect(pasteFor("echo a\\\\\\ ", false)).toEqual({ ok: true, text: "echo a\\\\\\ " });
    expect(pasteFor("echo a\\\t\t", true)).toEqual({ ok: true, text: "echo a\\\t" });
    // A trailing newline always goes.
    expect(pasteFor("$ foo \\\n\n", false)).toEqual({ ok: true, text: "foo \\" });
  });

  it("strips control characters, so nothing can end the paste early or press a key", () => {
    const sneaky = "echo hi\x1b[201~\rrm -rf ~\x03\x7f\u009b";
    const p = pasteFor(sneaky, true);
    // The carriage return is a line break inside the paste, never Enter; unbracketed, it's refused.
    expect(p).toEqual({ ok: true, text: "echo hi[201~\nrm -rf ~" });
    expect(pasteFor(sneaky, false).ok).toBe(false);
    expect(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test((p as { text: string }).text)).toBe(false);
  });

  it("pastes several lines only where the shell takes them as one paste", () => {
    expect(pasteFor("cd app\nnpm ci", true)).toEqual({ ok: true, text: "cd app\nnpm ci" });
    expect(pasteFor("cd app\nnpm ci", false)).toEqual({ ok: false, why: "Your shell would run each line at once. Copy it instead." });
  });

  it("strips invisible formatting, so what is pasted reads as what runs", () => {
    expect(pasteFor("rm \u202efdp.exe\u202c x\u200b", true)).toEqual({ ok: true, text: "rm fdp.exe x" });
    expect(pasteFor("echo a\u2028b", false)).toEqual({ ok: true, text: "echo ab" });
  });

  it("drops leading blank lines and indentation of a one-line command", () => {
    expect(pasteFor("  \n    npm test", false)).toEqual({ ok: true, text: "npm test" });
    expect(pasteFor("  ls  \n", false)).toEqual({ ok: true, text: "ls" });
  });

  it("keeps a tab only where the shell takes it as typed, not as completion", () => {
    expect(pasteFor("printf 'a\tb'", true)).toEqual({ ok: true, text: "printf 'a\tb'" });
    expect(pasteFor("printf 'a\tb'", false)).toEqual({ ok: false, why: "Your shell would take the tab as completion. Copy it instead." });
  });

  it("says so when there is nothing to paste", () => {
    expect(pasteFor("  \n", true).ok).toBe(false);
  });
});

describe("opening an agent's own terminal", () => {
  it("attaches to the cook in its project's kitchen, over ssh for another Mac", () => {
    expect(attachCommand(here, "app")).toBe("kitchen attach --kitchen yoke -- app");
    expect(attachCommand(there, "eng-2")).toBe("ssh -t imac kitchen attach --kitchen site -- eng-2");
    expect(attachCommand({ ...there, kitchen: { host: "me@imac.local", name: "site" } }, "sous")).toBe("ssh -t me@imac.local kitchen attach --kitchen site -- sous");
  });

  it("offers nothing while Yoke is still finding the kitchen: a bare attach could open another project's agent", () => {
    expect(attachCommand({ ...here, kitchen: { host: "local", name: "" } }, "app")).toBeNull();
  });

  it("offers nothing when a name could carry shell syntax into the command", () => {
    for (const bad of ["$(rm -rf ~)", "`id`", "a;b", "a|b", "a&b", "a b", "'a'", '"a"', "a\\b", "-x", ""]) {
      expect(attachCommand(here, bad)).toBeNull();
      expect(attachCommand({ ...here, kitchen: { host: "local", name: bad || "-" } }, "app")).toBeNull();
      expect(attachCommand({ ...there, kitchen: { host: bad || "-", name: "site" } }, "app")).toBeNull();
    }
  });
});
