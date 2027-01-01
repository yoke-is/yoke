// A toast says what failed in plain words and what to do next. A tool's own text (bd, ssh, an OS
// error) goes to the log instead. The scan below reads every toast in src/ and refuses one that
// prints a caught error's text without `plainWords`, and every use of such text in SCREENS.
// Known limit: text built in one file and shown by another file's toast isn't followed.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { plainSentence, plainWords } from "./logic";

const platform = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("./platform", () => ({ get browserGuest() { return platform.browserGuest; } }));

const AGAIN = "Try again, and use Report a problem if it keeps happening.";
const SAVE = { from: "Yoke", failed: "something went wrong." };

describe("plainWords", () => {
  const said = (e: unknown, says = SAVE) => {
    const call = vi.fn(async (_cmd: string, _args: Record<string, unknown>) => null);
    return { words: plainWords(call, e, says), logged: call.mock.calls.map(([cmd, a]) => [cmd, a.line]) };
  };

  it.each([
    [{ kind: "failed", message: "command failed: bd update: Error: no such table." }, `something went wrong. ${AGAIN}`],
    [{ kind: "store", message: "settings: Permission denied (os error 13)" }, `something went wrong. ${AGAIN}`],
    [{ kind: "failed", message: "command failed: Remote project was not added: the connection check failed on mini: Permission denied, please try again." }, `something went wrong. ${AGAIN}`],
    [{ kind: "unreachable", message: "can't reach mini: ssh: connection refused" }, "couldn't reach Yoke. Try again once it's reachable."],
    [{ kind: "unreachable", message: "can't reach imac: Yoke couldn't confirm that the Mac answering is the one this Mac knows as imac. If it is, connect once in Terminal with `ssh imac` and accept its key, then try again." }, "Yoke couldn't confirm it's the right Mac. The Agents panel in Chat shows how to fix that."],
    [{ kind: "unreachable", message: "can't reach mini: me@mini: Permission denied (publickey)." }, "the project's Mac refused the login. Check the account name, that this Mac's SSH key is authorized there, and that Remote Login allows that account (System Settings → General → Sharing), then try again."],
    [{ kind: "unreachable", message: 'can\'t reach mini: Load key "/Users/me/.ssh/key": Permission denied\nme@mini: Permission denied (publickey).' }, "this Mac's SSH key or settings couldn't be used. Check the files in ~/.ssh, then try again."],
    [{ kind: "unreachable", message: "can't reach mini: Bad owner or permissions on /Users/me/.ssh/config" }, "this Mac's SSH key or settings couldn't be used. Check the files in ~/.ssh, then try again."],
    [{ kind: "terminal", message: "couldn't start your shell: Unable to spawn /bin/fish" }, `something went wrong. ${AGAIN}`],
    [{ kind: "invalid", message: "Permission denied (os error 13)" }, `something went wrong. ${AGAIN}`],
    [{ kind: "store", message: "settings: no account acc-1" }, `something went wrong. ${AGAIN}`],
    [new TypeError("Importing a module script failed."), `something went wrong. ${AGAIN}`],
  ])("keeps a tool's text out of the toast and in the log: %o", (e, words) => {
    const kind = e instanceof Error ? "failed" : e.kind;
    expect(said(e)).toEqual({ words, logged: [["log_ui", `the window left out: ${kind}: ${e.message}`]] });
  });

  it.each([
    [{ kind: "stopped", message: "Everything is stopped. Resume to add a task." }, "Everything is stopped. Resume to add a task."],
    [{ kind: "invalid", message: "Someone changed who is Accountable since" }, "Someone changed who is Accountable since"],
    [{ kind: "failed", message: "This invite was already used, or isn't valid. Ask the owner for a new link." }, "This invite was already used, or isn't valid. Ask the owner for a new link."],
    [{ kind: "failed", message: "only an Admin or Collaborator can change who is Accountable." }, "only an Admin or Collaborator can change who is Accountable."],
    [{ kind: "store", message: "settings: That file is empty." }, "That file is empty."],
    [{ kind: "store", message: "settings: Name the account" }, "Name the account."],
    [{ kind: "store", message: "settings: sign in to Work first" }, "sign in to Work first."],
    [{ kind: "store", message: "settings: a number needs its country code, like +1 415 555 0100" }, "a number needs its country code, like +1 415 555 0100."],
    [{ kind: "store", message: "settings: an alias is letters, digits, - or _" }, "an alias is letters, digits, - or _."],
    [{ kind: "store", message: "settings: project folder must be an absolute path" }, "project folder must be an absolute path."],
    [{ kind: "store", message: "settings: project name is empty" }, "project name is empty."],
    [{ kind: "store", message: "settings: only http and https links open" }, "only http and https links open."],
    [{ kind: "terminal", message: "That terminal has closed." }, "That terminal has closed."],
    [{ kind: "failed", message: "command failed: Could not prepare this project's swarm. Check its folder and setup, then retry." }, "Could not prepare this project's swarm. Check its folder and setup, then retry."],
    [{ kind: "refused", message: "Could not start this project's swarm on its Mac. Log in to the selected Mac's desktop as its SSH account, then retry." }, "Could not start this project's swarm on its Mac. Log in to the selected Mac's desktop as its SSH account, then retry."],
    [new Error("This browser no longer has the key to this project. Ask the owner for a new link."), "This browser no longer has the key to this project. Ask the owner for a new link."],
  ])("keeps the words Yoke wrote for the person: %o", (e, words) => {
    expect(said(e)).toEqual({ words, logged: [] });
  });

  it("doesn't send a browser guest to Report a problem, which the browser can't send", () => {
    platform.browserGuest = true;
    try { expect(said({ kind: "failed", message: "x" }).words).toBe("something went wrong. Try again."); } finally { platform.browserGuest = false; }
  });

  it("logs the same left-out text once a minute, for a screen that reads every few seconds", () => {
    const e = { kind: "failed", message: "bd list: exit 7" };
    vi.useFakeTimers();
    try {
      expect(said(e).logged).toHaveLength(1);
      vi.advanceTimersByTime(59_000);
      expect(said(e).logged).toHaveLength(0);
      vi.advanceTimersByTime(1_000);
      expect(said(e).logged).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("starts with a capital when it stands alone", () => {
    expect(plainSentence(async () => null, { kind: "timeout", message: "timed out: ssh mini" }, { from: "the project's Mac" })).toBe("The project's Mac didn't answer in time. Try again in a moment.");
  });

  it("still gives words when the log can't be written", async () => {
    const call = () => { throw new Error("no log"); };
    expect(plainWords(call, { kind: "failed", message: "x" }, SAVE)).toBe(`something went wrong. ${AGAIN}`);
    await Promise.resolve();
  });
});

const PLAIN = ["plainWords", "plainSentence", "refusalWords"];
const name = (n: ts.Expression) => (ts.isPropertyAccessExpression(n) ? n.name.text : n.getText());

/** Lines of `source` whose toast (`toast(…)`, `x.toast(…)`, `this.flash = …`) prints an error's raw text. */
function rawToasts(source: string): number[] {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const helpers = new Map<string, ts.Node>();
  const found = new Set<number>();
  /** Whether `n` yields a caught error's text: its `.message`, `String(e)`, or a helper here that returns either. */
  const raw = (n: ts.Node, inside: ts.Node[] = []): boolean => {
    if (ts.isCallExpression(n)) {
      const to = name(n.expression);
      if (PLAIN.includes(to)) return false;
      if (to === "String" && /^(e|err|error|reason)$/.test(n.arguments[0]?.getText() ?? "")) return true;
      const helper = ts.isIdentifier(n.expression) ? helpers.get(to) : undefined;
      if (helper && !inside.includes(helper) && raw(helper, [...inside, helper])) return true;
    }
    // Shown only for kinds worded for the person.
    if (ts.isConditionalExpression(n) && /\.kind\b/.test(n.condition.getText())) return raw(n.whenFalse, inside);
    if (ts.isPropertyAccessExpression(n) && n.name.text === "message") return true;
    return ts.forEachChild(n, (c) => raw(c, inside)) ?? false;
  };
  const walk = (n: ts.Node, visit: (n: ts.Node) => void) => { visit(n); ts.forEachChild(n, (c) => walk(c, visit)); };
  walk(sf, (n) => {
    // Only one-line helpers (`const message = (e) => …`) and text functions, never whole actions.
    if (ts.isFunctionDeclaration(n) && n.name && n.type?.getText() === "string") helpers.set(n.name.text, n);
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isArrowFunction(n.initializer) && !ts.isBlock(n.initializer.body)) helpers.set(n.name.getText(), n.initializer.body);
  });
  walk(sf, (n) => {
    const shown = ts.isCallExpression(n) && name(n.expression) === "toast" ? n.arguments[0]
      : ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && name(n.left) === "flash" ? n.right : undefined;
    if (shown && raw(shown)) found.add(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1);
  });
  return [...found];
}

describe("every toast in src/", () => {
  it("prints no caught error's raw text", () => {
    const src = fileURLToPath(new URL(".", import.meta.url));
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    const bad = files.flatMap((f) => rawToasts(readFileSync(join(src, f), "utf8")).map((line) => `${f}:${line}`));
    expect(bad, "Use plainWords(call, e, …) from src/logic.ts in these toasts").toEqual([]);
  });

  it.each([
    "this.toast(`Couldn't open it: ${asUiError(e).message}`);",
    "toast((e as UiError).message);",
    "run().catch((error) => toast(error.message));",
    "this.flash = `Couldn't change it: ${toUiError(e).message}`;",
    "function errText(e: unknown): string { return String(e); }\ndeps.toast(errText(e));",
    "const why = (e: any) => e?.message ?? 'no';\ntoast(`Couldn't: ${why(e)}`);",
  ])("catches %s", (code) => expect(rawToasts(code)).toHaveLength(1));

  it.each([
    "console.error(`open: ${e.message}`);",
    "void call('log_ui', { line: `open: ${e.message}` });",
    "toast(`Couldn't open it: ${plainWords(call, e)}`);",
    "toast(e?.kind === 'refused' ? e.message : \"Finder couldn't show that file.\");",
    "const message = 'Saved.';\ntoast(message);",
    "toast('Saved.');\nconsole.error(e.message);",
  ])("leaves %s alone", (code) => expect(rawToasts(code)).toEqual([]));
});

/** Screens that show a failed action outside a toast. */
const SCREENS = [
  "accounts.ts", "canvas/panel.ts", "components/addForm.ts", "components/attachments.ts", "components/deployView.ts",
  "components/libraryView.ts", "components/linkDevice.ts", "components/sessionMembers.ts", "components/terminalDrawer.ts", "components/yourMacsSection.ts", "dm.ts", "settings.ts", "stop.ts",
];

/** Lines of `source` that use a caught error's raw text (`e.message`, `String(e)`) other than to log it,
 *  test it, or show a kind worded for the person. */
function rawErrors(source: string): number[] {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const found = new Set<number>();
  const bare = (n: ts.Expression): string => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) ? bare(n.expression) : n.getText());
  const caught = (n?: ts.Expression) => !!n && /^(e|err|error|reason|failed|failure|(this|s)\.error)$/.test(bare(n));
  const walk = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const to = n.expression.getText();
      if (PLAIN.includes(to) || to.startsWith("console.") || to.endsWith(".exec")) return;
      if (to === "String" && caught(n.arguments[0])) found.add(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1);
    }
    if (ts.isConditionalExpression(n) && /\.kind\b/.test(n.condition.getText())) return walk(n.whenFalse);
    if (ts.isPropertyAccessExpression(n) && n.name.text === "message" && caught(n.expression) && !ts.isPropertyAccessExpression(n.parent)) found.add(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1);
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return [...found];
}

describe("screens that show an error outside a toast", () => {
  it.each(SCREENS)("%s shows no caught error's raw text", (f) => {
    const source = readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8");
    expect(rawErrors(source), "Use plainWords or plainSentence from src/logic.ts").toEqual([]);
  });

  it.each([
    "status = `Can't load: ${(e as UiError).message}`;",
    "status = (e as { message?: string })?.message ?? 'no';",
    "say(err.message);",
    "const msg = (e: unknown) => String(e);",
  ])("catches %s", (code) => expect(rawErrors(code)).toHaveLength(1));

  it.each([
    "console.error(e.message);",
    "status = plainSentence(call, e);",
    "const text = err.kind === 'stopped' ? err.message : why(err);",
    "row(e.message.body);",
  ])("leaves %s alone", (code) => expect(rawErrors(code)).toEqual([]));
});
