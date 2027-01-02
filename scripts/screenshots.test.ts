import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import ts from "typescript";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

it("publishes generated assets in isolation, preserves newer captures and refuses unsafe inputs", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/screenshots", "-p", "test_publish.py"], { cwd: root, timeout: 45_000, stdio: "pipe" })).not.toThrow();
}, 50_000);

it("finds each feature bullet's demo id in What's new, skips Fixes, and lists bullets with none", async () => {
  const { featureDemos } = await import("./changelog/release-copy.mjs");
  const notes = [
    "# Yoke v1.2.3",
    "## What's new",
    "### Chat",
    "- **Pills:** in chat. <!-- demo:old --> <!-- demo:task-pills -->",
    "- **No picture:** yet.",
    "### Fixes",
    "- A fix.",
    "## Upgrading",
    "- Not a feature. <!-- demo:elsewhere -->",
  ].join("\n");
  expect(featureDemos(notes)).toEqual({ ids: ["task-pills"], missing: ["- **No picture:** yet."] });
});

it("takes release pictures with a made-up name for the sample data's other Mac", async () => {
  const { madeUpMac, openMock } = await import("./screenshots/release-features.mjs");
  const code = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "dev/mock.ts"), "utf8");
  const words = code.match(/id: "01SEEDREMOTE", name: "([^"]+)"/)![1].split(" ");
  const routes = new Map<string, (route: unknown) => Promise<void>>();
  const page = {
    setDefaultTimeout() {}, goto: async () => {}, locator: () => ({ waitFor: async () => {} }),
    route: async (url: string, answer: (route: unknown) => Promise<void>) => { routes.set(url, answer); },
  };
  const granted: unknown[] = [];
  const context = { newPage: async () => page, grantPermissions: async (...args: unknown[]) => { granted.push(args); } };
  await openMock({ newContext: async () => context }, new URL("http://127.0.0.1:4321/dev/mock.html"), "");
  // Without these a copy is refused, and the Share pictures show that.
  expect(granted).toEqual([[["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:4321" }]]);
  let sent = "";
  await routes.get("**/dev/mock.ts*")!({ fetch: async () => ({ text: async () => code }), fulfill: async (answer: { body: string }) => { sent = answer.body; } });
  expect(sent).toContain('id: "01SEEDREMOTE", name: "Sunroom iMac"');
  expect(sent).toContain('name: "sunroom-imac"');
  if (words.join(" ") !== "Sunroom iMac") expect(sent).not.toMatch(new RegExp(words.join("[ -]?"), "i"));
  expect(() => madeUpMac("no sample Mac here")).toThrow(/could show in a picture/);
});

it("finds task ids, the sample Macs' computer names and internal tool names in a release picture's text", async () => {
  const { internalWords, sampleHosts } = await import("./screenshots/release-features.mjs");
  const hosts = sampleHosts(readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "dev/mock.ts"), "utf8"));
  expect(hosts).toEqual(expect.arrayContaining(["studio-mini", "den-imac", "imac", "offline.local"]));
  const shown = "Unblocked task-7k2.6 and srch-52\nOne login on studio-mini. No limits from imac yet\nKnightwatch reviews\nPlow\nThe Kitchen there is too old";
  expect(internalWords(shown, hosts)).toEqual(["task-7k2.6", "srch-52", "Knightwatch", "Plow", "Kitchen", "studio-mini", "imac"]);
  for (const name of ["Sunroom-iMac.local", "Studio-Mac-mini.local"]) expect(internalWords(`SSH address: ${name}`, hosts)).toEqual([name]);
  expect(internalWords("Sunroom iMac, task-based, yoke-app, a design studio, plowed, GPT-5, SHA-256, offlineXlocal", hosts)).toEqual([]);
});

it("points each step at the middle of what shows of its control, in percent of the picture", async () => {
  const { pointIn } = await import("./screenshots/release-features.mjs");
  const clip = { x: 100, y: 50, width: 800, height: 450 };
  expect(pointIn({ x: 480, y: 250, width: 40, height: 50 }, clip)).toEqual({ x: 50, y: 50 });
  // Half of it is cut off by the picture's left edge: the point is in the half that shows.
  expect(pointIn({ x: 0, y: 50, width: 200, height: 45 }, clip)).toEqual({ x: 6.3, y: 5 });
  expect(pointIn({ x: 480, y: 500, width: 40, height: 50 }, clip)).toBeNull();
  expect(pointIn({ x: 0, y: 250, width: 100, height: 50 }, clip)).toBeNull();
});

/** A page stand-in: `shows` lists the selectors that match, `later` the ones that appear on a wait. */
function fakePage(shows: string[], later: string[] = []) {
  const waited: string[] = [];
  const page = {
    locator: (sel: string) => ({
      count: async () => (shows.includes(sel) ? 1 : 0),
      first: () => ({
        waitFor: async () => {
          waited.push(sel);
          if (later.includes(sel)) shows.push(sel);
          if (!shows.includes(sel)) throw Error(`Timeout waiting for ${sel}`);
        },
      }),
    }),
  };
  return { page, waited };
}

it("waits for the framed element and every step's control before the picture is taken", async () => {
  const { ready } = await import("./screenshots/release-features.mjs");
  const steps = [{ text: "a", at: ".drawer .pick" }, { text: "b", at: ".drawer .who" }];
  const { page, waited } = fakePage([".drawer"], [".drawer .pick", ".drawer .who"]);
  await ready(page, ".drawer", steps);
  expect(waited).toEqual([".drawer", ".drawer .pick", ".drawer .who"]);
});

it("says the marked element was redrawn, and to frame by a stable selector, when its mark is gone", async () => {
  const { ready } = await import("./screenshots/release-features.mjs");
  const { page } = fakePage([".drawer .task-assignee"]);
  await expect(ready(page, "[data-release-frame]", [])).rejects.toThrow(/redrew.*stable/);
  await expect(ready(fakePage([".drawer"]).page, ".drawer", [{ text: "Pick someone", at: ".pick" }])).rejects.toThrow(/"Pick someone" \(\.pick\) never showed/);
});

it("gives every scene two or more steps, so any of them can be demoed in a release", async () => {
  const { SCENES } = await import("./screenshots/release-scenes.mjs");
  const short = Object.entries(SCENES).filter(([, s]) => (s.steps?.length ?? 0) < 2).map(([id]) => id);
  expect(short).toEqual([]);
});

it("keeps --all, the check of every scene, away from the bundled release pictures", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const args of [["--all"], ["--all", "--out", "src/assets/whats-new/release"], ["--all", "--out", "x", "--version", "1.2.3"]]) {
    expect(() => execFileSync("node", ["scripts/screenshots/release-features.mjs", ...args], { cwd: root, stdio: "pipe", env: { ...process.env, YOKE_MOCK_URL: "" } })).toThrow(/Pass only --out DIR with --all/);
  }
}, 30_000);

it("runs only the scenes --scenes names, as a check kept away from the bundled release pictures", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const { SCENES } = await import("./screenshots/release-scenes.mjs");
  const [a, b] = Object.keys(SCENES);
  const run = (...args: string[]) => {
    try {
      execFileSync("node", ["scripts/screenshots/release-features.mjs", ...args], { cwd: root, stdio: "pipe", env: { ...process.env, YOKE_MOCK_URL: "https://example.com/" } });
      return "";
    } catch (e) {
      return String((e as { stderr: Buffer }).stderr);
    }
  };
  for (const args of [["--scenes", a], ["--scenes", a, "--out", "src/assets/whats-new/release"], ["--scenes", a, "--out", "x", "--version", "1.2.3"], ["--scenes", a, "--out", "x", "--all"]]) {
    expect(run(...args)).toMatch(/Pass only --out DIR with --scenes/);
  }
  expect(run("--scenes", `${a},no-such-scene`, "--out", "x")).toMatch(/No scene in scripts\/screenshots\/release-scenes\.mjs for: no-such-scene$/m);
  expect(run("--scenes", " , ", "--out", "x")).toMatch(/No scene in scripts\/screenshots\/release-scenes\.mjs for: \(none named\)/);
  const { chosenScenes } = await import("./screenshots/release-features.mjs");
  expect(chosenScenes("x, y,x,,z", { x: {}, y: {}, z: {} })).toEqual(["x", "y", "z"]);
  // Known ids get past the choice of scenes, as far as the check of the mock page's address.
  expect(run("--scenes", `${a}, ${b},${a}`, "--out", "x")).toMatch(/Set YOKE_MOCK_URL to the local dev\/mock\.html/);
}, 30_000);

it("leaves the bundled pictures alone until the last scene, then swaps them, and keeps them when a scene fails", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { replacePictures } = await import("./screenshots/release-features.mjs");
  const out = mkdtempSync(join(tmpdir(), "bundled-"));
  const files = () => readdirSync(out).sort();
  try {
    writeFileSync(join(out, "old.png"), "old");
    writeFileSync(join(out, "captures.json"), "{}");
    let used = "";
    await expect(replacePictures(out, async (dir: string) => {
      writeFileSync(join(dir, "one.png"), "1");
      throw Error("Scene two");
    })).rejects.toThrow("Scene two");
    expect(files()).toEqual(["captures.json", "old.png"]);
    const images = [{ file: "one.png" }, { file: "two.png" }];
    await expect(replacePictures(out, async (dir: string) => {
      used = dir;
      for (const { file } of images) {
        writeFileSync(join(dir, file), file);
        expect(files()).toEqual(["captures.json", "old.png"]);
      }
      return images;
    })).resolves.toEqual(images);
    expect(files()).toEqual(["captures.json", "one.png", "two.png"]);
    expect(readFileSync(join(out, "two.png"), "utf8")).toBe("two.png");
    expect(() => readdirSync(used)).toThrow(/ENOENT/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

/** Whether a template piece builds a class name: a `class="` attribute still open in the template's
 *  text so far, or the template's value used as a `class`/`className` property, a `.className =`
 *  assignment or a `classList` argument (through parentheses, a ?: branch, `+`, `||` or `??`). */
function classContext(node: ts.TemplateHead | ts.TemplateMiddle): boolean {
  const template = ts.isTemplateHead(node) ? node.parent : node.parent.parent;
  if (!ts.isTemplateExpression(template)) return false;
  // The template's text up to and including this piece.
  let upTo = template.head.text;
  for (const span of template.templateSpans) {
    if (node === template.head) break;
    upTo += "${}" + span.literal.text;
    if (span.literal === node) break;
  }
  if (/class="[^"]*$/.test(upTo)) return true;
  let use: ts.Node = template;
  for (;;) {
    const up = use.parent;
    if (ts.isParenthesizedExpression(up)) use = up;
    else if (ts.isConditionalExpression(up) && up.condition !== use) use = up;
    else if (ts.isBinaryExpression(up) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(up.operatorToken.kind)) use = up;
    else break;
  }
  const at = use.parent;
  if (ts.isPropertyAssignment(at)) return /^["']?class(Name)?["']?$/.test(at.name.getText());
  if (ts.isBinaryExpression(at)) return [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken].includes(at.operatorToken.kind) && /\.className$/.test(at.left.getText());
  if (ts.isCallExpression(at)) {
    const callee = at.expression.getText();
    return /\.classList\.(add|toggle|replace)$/.test(callee) || (/\.setAttribute$/.test(callee) && at.arguments[0]?.getText().slice(1, -1) === "class");
  }
  return false;
}

/** The text of every string and template piece in a source file, with the property each sits under. */
function literals(file: string, text: string): { text: string; key?: string; head?: boolean; cls?: boolean }[] {
  const out: { text: string; key?: string; head?: boolean; cls?: boolean }[] = [];
  const visit = (node: ts.Node) => {
    const parent = node.parent;
    const key = parent && ts.isPropertyAssignment(parent) && parent.initializer === node ? parent.name.getText() : undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ text: node.text, key });
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) out.push({ text: node.text, head: true, cls: classContext(node) });
    else if (ts.isTemplateTail(node)) out.push({ text: node.text });
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return out;
}

/** The class prefix a template piece ends in, such as `lane-` in `lane lane-${col}`, when it builds a class. */
const classPrefix = (l: { text: string; head?: boolean; cls?: boolean }) =>
  l.head && l.cls && /\S$/.test(l.text) ? l.text.split(/\s+/).pop()!.replace(/^.*class="/, "") : undefined;

it("counts a template's prefix as a class only where it builds one", () => {
  const prefixes = (code: string) => literals("x.ts", code).map(classPrefix).filter(Boolean);
  expect(prefixes("h('div', { class: `lane lane-${k}` });")).toEqual(["lane-"]);
  expect(prefixes("el.innerHTML = `<div class=\"lane ${a} tone-${t}\">`;")).toEqual(["tone-"]);
  expect(prefixes("el.innerHTML = `<b>${n}</b><i class=\"tone-${t}\">${x}</i>`;")).toEqual(["tone-"]);
  expect(prefixes("h('i', { class: on ? `x-${k}` : 'x' });")).toEqual(["x-"]);
  expect(prefixes("el.className += ` v-${k}`; el.setAttribute('class', `u-${k}`);")).toEqual(["v-", "u-"]);
  expect(prefixes("el.className = base + ` y-${k}`;")).toEqual(["y-"]);
  expect(prefixes("el.classList.add(`z-${k}`);")).toEqual(["z-"]);
  expect(prefixes("const id = `msg-${k}`; el.dataset.msg = `mem-${k}`;")).toEqual([]);
  expect(prefixes("h('i', { class: `w-${k}` ? 'a' : 'b' });")).toEqual([]);
});

it("points every scene at classes the app still draws", async () => {
  // A class renamed or removed in src/ strands its scene until the next release needs it; the
  // full capture only runs in a non-required job, so check the names here, in the required one.
  const root = fileURLToPath(new URL("../", import.meta.url));
  const src = join(root, "src");
  // Only TypeScript draws elements; a CSS rule can outlive the element it styled.
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  const tokens = new Set<string>();
  const prefixes = new Set<string>();
  for (const f of files) {
    for (const l of literals(f, readFileSync(join(src, f), "utf8"))) {
      const words = l.text.split(/\s+/).filter(Boolean);
      // "a b" in a class string, or ".a" / "x.a > .b" in a selector string.
      for (const w of words) {
        tokens.add(w);
        for (const [, cls] of w.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)) tokens.add(cls);
      }
      // `lane-${col}`: the fixed text right before the hole ends in the class's prefix.
      const prefix = classPrefix(l);
      if (prefix) prefixes.add(prefix);
    }
  }
  const drawn = (cls: string) => tokens.has(cls) || (cls.includes("-") && prefixes.has(cls.slice(0, cls.lastIndexOf("-") + 1)));
  // Selectors: each step's control, and every other literal in the scenes file (run() and its
  // helpers), less what's said to the reader and module paths.
  const { SCENES } = await import("./screenshots/release-scenes.mjs");
  const path = join(root, "scripts/screenshots/release-scenes.mjs");
  const selectors = [
    ...Object.values(SCENES as Record<string, { steps?: { at: string }[] }>).flatMap((s) => (s.steps ?? []).map((x) => x.at)),
    ...literals(path, readFileSync(path, "utf8")).filter((l) => l.key !== "text" && l.key !== "alt" && !/^(\.\.?)?\//.test(l.text)).map((l) => l.text),
  ];
  const missing = new Set<string>();
  for (const at of selectors) {
    for (const [, cls] of at.matchAll(/(?<!\d)\.(-?[A-Za-z_][\w-]*)/g)) if (!drawn(cls)) missing.add(`.${cls} (${at})`);
  }
  expect([...missing]).toEqual([]);
});

/**
 * Pages for captureScene. Each entry of `reloads` says what that page does while its scene runs:
 * nothing, reload and break the scene's next call (as Playwright does), or reload quietly.
 */
function scenePages(reloads: ("no" | "breaks" | "quiet" | "hash")[], { lateListener = false } = {}) {
  const opened: string[] = [], closed: number[] = [];
  const open = async (query: string) => {
    const n = opened.push(query) - 1;
    const heard: Record<string, ((f: unknown) => void)[]> = {};
    const main = { url: () => `http://127.0.0.1/dev/mock.html?${query}` };
    const emit = (event: string) => (heard[event] ?? []).forEach((fn) => fn(main));
    return {
      n,
      on: (event: string, fn: (f: unknown) => void) => (heard[event] ??= []).push(fn),
      mainFrame: () => main,
      url: () => main.url(),
      sceneStep: () => {
        if (reloads[n] === "no") return;
        // As Playwright reports them: a URL change within the page is a navigation with no new document.
        if (reloads[n] === "hash") return emit("framenavigated");
        // A reload that began before the listener was on goes unheard.
        if (!lateListener) { emit("framenavigated"); emit("domcontentloaded"); }
        if (reloads[n] === "breaks") throw Error("page.evaluate: Execution context was destroyed, most likely because of a navigation.");
      },
      evaluate: async () => false,
      locator: () => ({ count: async () => 1, first: () => ({ waitFor: async () => {} }) }),
      context: () => ({ close: async () => { closed.push(n); } }),
    };
  };
  type Page = Awaited<ReturnType<typeof open>>;
  const scene = { query: "members=2", steps: [], run: async ({ page }: { page: Page }) => { page.sceneStep(); return { selector: ".window" }; } };
  const shoot = async (page: Page, id: string) => ({ id, page: page.n });
  return { open, scene, shoot, opened, closed };
}

describe("captureScene", () => {
  let said: ReturnType<typeof vi.spyOn>;
  // Not in GitHub Actions unless a test says so: these made-up scenes must not warn on a real run.
  beforeEach(() => { vi.stubEnv("GITHUB_ACTIONS", ""); said = vi.spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => { vi.unstubAllEnvs(); said.mockRestore(); });

  it("takes a scene again from a fresh page when the page navigated while it ran", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    const { open, scene, shoot, opened, closed } = scenePages(["breaks", "no"]);
    await expect(captureScene("waiting-to-join", scene, open, shoot)).resolves.toEqual({ id: "waiting-to-join", page: 1 });
    expect(opened).toEqual(["members=2", "members=2"]);
    expect(closed.sort()).toEqual([0, 1]);
    expect(said.mock.calls.flat().join("\n")).toMatch(/waiting-to-join: the page navigated .*trying once more/);
  });

  it("counts a navigation the listener missed, from the error it caused", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    const { open, scene, shoot } = scenePages(["breaks", "no"], { lateListener: true });
    await expect(captureScene("waiting-to-join", scene, open, shoot)).resolves.toEqual({ id: "waiting-to-join", page: 1 });
  });

  it("keeps no picture taken after a quiet reload: the reloaded page lost what the scene did", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    const { open, scene, shoot } = scenePages(["quiet", "no"]);
    await expect(captureScene("waiting-to-join", scene, open, shoot)).resolves.toEqual({ id: "waiting-to-join", page: 1 });
  });

  it("names the navigation when the second try has one too", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    const { open, scene, shoot, opened } = scenePages(["breaks", "breaks"]);
    await expect(captureScene("waiting-to-join", scene, open, shoot)).rejects.toThrow(/^Scene waiting-to-join: .*Execution context was destroyed.*\(the page navigated to http:\/\/127\.0\.0\.1\/dev\/mock\.html\?members=2 while the scene ran\)/);
    expect(opened).toHaveLength(2);
  });

  it("still takes a scene again when a redraw dropped what frame() marked", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    const { open: plain, shoot, opened } = scenePages(["no", "no"]);
    // The first page marked something and lost the mark; the second keeps it.
    const open = async (query: string) => {
      const page = await plain(query);
      const lost = page.n === 0;
      return { ...page, evaluate: async () => true, locator: () => ({ count: async () => (lost ? 0 : 1), first: () => ({ waitFor: async () => {} }) }) };
    };
    const redraws = { query: "", steps: [], run: async ({ page }: { page: { n: number } }) => {
      if (page.n === 0) throw Error("Timeout waiting for [data-release-frame]");
      return { selector: "[data-release-frame]" };
    } };
    await expect(captureScene("redraw", redraws, open, shoot)).resolves.toEqual({ id: "redraw", page: 1 });
    expect(opened).toHaveLength(2);
    expect(said.mock.calls.flat().join("\n")).toMatch(/redraw: the page redrew what frame\(\) marked; give this scene a stable selector/);
  });

  it("takes a scene again when a redraw took a control away as it was measured, and fails when it is missing both times", async () => {
    const { captureScene, measured, sceneClip } = await import("./screenshots/release-features.mjs");
    const still = { query: "", steps: [], run: async () => ({ selector: ".card" }) };
    const pages = (sized: (n: number) => boolean) => {
      let n = 0;
      return async () => {
        const at = n++;
        const card = { boundingBox: async () => (sized(at) ? { x: 0, y: 0, width: 100, height: 50 } : null), waitFor: async () => {} };
        return { n: at, on: () => {}, url: () => "", evaluate: async () => false, viewportSize: () => ({ width: 1280, height: 860 }), locator: () => ({ first: () => card }), context: () => ({ close: async () => {} }) };
      };
    };
    const shot = async (page: { n: number }, id: string, selector: string, pad: number) => { await sceneClip(page as never, id, selector, pad); return page.n; };
    const flaky: string[] = [];
    await expect(captureScene("card", still, pages((n) => n > 0), shot, { flaky })).resolves.toBe(1);
    expect(flaky).toEqual(["card: something in it had no size when it was measured (Nothing to capture for card)"]);
    await expect(captureScene("card", still, pages(() => false), shot)).rejects.toThrow(/^Scene card: Nothing to capture for card$/);
    let runs = 0;
    const scrolls = { ...still, run: async () => { if (!runs++) throw Error("locator.scrollIntoViewIfNeeded: Element is not attached to the DOM"); return { selector: ".card" }; } };
    await expect(captureScene("card", scrolls, pages(() => true), shot)).resolves.toBe(1);
    // One of its steps' controls, rather than what the picture frames.
    const step = async (page: { n: number }) => {
      const control = { evaluate: async () => (page.n > 0 ? { x: 10, y: 10, width: 20, height: 20 } : null) };
      await measured({ locator: () => ({ all: async () => [control] }) } as never, [{ text: "Press it.", at: ".go" }] as never, { x: 0, y: 0, width: 100, height: 100 });
      return page.n;
    };
    await expect(captureScene("card", still, pages(() => true), step)).resolves.toBe(1);
  });

  it("measures again when a redraw took something away meanwhile, for a while, and not when frame()'s mark is gone", async () => {
    const { framed } = await import("./screenshots/release-features.mjs");
    const sized = { x: 10, y: 10, width: 20, height: 20 };
    /** A page whose frame and control each show the next of `frames` and `controls`, then the last one again. */
    const page = (frames: (typeof sized | null | Error)[], controls: (typeof sized | null | Error)[], marks = 1) => {
      let f = 0, c = 0;
      const next = <T>(from: (T | Error)[], at: number) => {
        const found = from[Math.min(at, from.length - 1)];
        if (found instanceof Error) throw found;
        return found;
      };
      const locator = (at: string) => ({
        first: () => ({ boundingBox: async () => next(frames, f++) }),
        all: async () => (at === ".go" ? [{ evaluate: async () => next(controls, c++) }] : []),
        count: async () => marks,
      });
      return { measures: () => f, evaluate: async () => {}, viewportSize: () => ({ width: 160, height: 90 }), locator };
    };
    const steps = [{ text: "Press it.", at: ".go" }];
    const run = (p: ReturnType<typeof page>, selector = ".card", forMs = 5000) => framed(p as never, "card", selector, 0, steps as never, forMs);

    const redrawn = page([sized, null, sized], [null, sized]);
    expect((await run(redrawn)).steps).toEqual([{ text: "Press it.", x: 50, y: 50 }]);
    expect(redrawn.measures()).toBe(3);

    const gone = Error("locator.evaluate: Element is not attached to the DOM");
    expect((await run(page([gone, sized], [gone, sized]))).steps).toEqual([{ text: "Press it.", x: 50, y: 50 }]);
    await expect(run(page([Error("Target closed"), sized], [sized]))).rejects.toThrow(/^Target closed$/);

    await expect(run(page([sized], [null]), ".card", 120)).rejects.toThrow(/^Nothing in the picture for "Press it\."/);
    const unmarked = page([null], [sized], 0);
    await expect(run(unmarked, "[data-release-frame]")).rejects.toThrow(/^Nothing to capture for card$/);
    expect(unmarked.measures()).toBe(1);
  });

  it("says once that the page navigated when a quiet reload spoils both tries", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    const { open, scene, shoot } = scenePages(["quiet", "quiet"]);
    await expect(captureScene("waiting-to-join", scene, open, shoot)).rejects.toThrow(/^Scene waiting-to-join: the page navigated to \S+members=2 while the scene ran$/);
  });

  it("keeps a picture when the URL only changed within the page", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    const { open, scene, shoot, opened } = scenePages(["hash"]);
    await expect(captureScene("waiting-to-join", scene, open, shoot)).resolves.toEqual({ id: "waiting-to-join", page: 0 });
    expect(opened).toHaveLength(1);
  });

  it("fails without trying again when the page never opened", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    let opens = 0;
    const open = async () => { opens++; throw Error("page.goto: net::ERR_ABORTED; maybe frame was detached because of a navigation"); };
    await expect(captureScene("gone", { query: "", steps: [], run: async () => ({ selector: ".window" }) }, open, async () => ({}))).rejects.toThrow(/^Scene gone: page\.goto/);
    expect(opens).toBe(1);
  });

  it("fails without trying again on an error that isn't a timeout", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    const { open, shoot, opened } = scenePages(["no", "no"]);
    const missing = { query: "", steps: [], run: async () => { throw Error("No task to open"); } };
    await expect(captureScene("gone", missing, open, shoot)).rejects.toThrow(/^Scene gone: No task to open$/);
    expect(opened).toHaveLength(1);
  });

  /** Made-up scenes: `slow` times out on its first page (`at` the step ready() waits for, or in the scene), `broken` on both. */
  async function timeouts(at: "scene" | "step") {
    const { errors } = await import("playwright-core");
    const { open: plain, shoot, opened, closed } = scenePages(["no", "no", "no", "no"]);
    const late = () => { throw new errors.TimeoutError("locator.waitFor: Timeout 15000ms exceeded.\nCall log:"); };
    const open = async (query: string) => {
      const page = await plain(query);
      const fails = query === "broken" || (query === "slow" && opened.filter((q) => q === "slow").length === 1);
      return { ...page, late: () => { if (fails && at === "scene") late(); }, locator: (s: string) => ({ count: async () => 1, first: () => ({ waitFor: async () => { if (fails && at === "step" && s === ".pick") late(); } }) }) };
    };
    const scene = (query: string) => ({ query, steps: [{ text: "Pick", at: ".pick" }], run: async ({ page }: { page: { late: () => void } }) => { page.late(); return { selector: ".window" }; } });
    return { scenes: { fine: scene("fine"), slow: scene("slow"), broken: scene("broken") }, open, shoot, opened, closed };
  }

  it.each(["scene", "step"] as const)("takes a scene again when a wait timed out in the %s, and names it at the end", async (at) => {
    const { captureScenes } = await import("./screenshots/release-features.mjs");
    const { scenes, open, shoot, opened, closed } = await timeouts(at);
    await expect(captureScenes(["slow", "fine"], scenes, open, shoot)).resolves.toEqual([{ id: "slow", page: 1 }, { id: "fine", page: 2 }]);
    expect(opened).toEqual(["slow", "slow", "fine"]);
    expect(closed).toEqual([0, 1, 2]);
    const summary = said.mock.calls.at(-1)?.[0];
    expect(summary).toMatch(/^Passed only on the second try, so still worth fixing \(1\):\n  slow: timed out \(.*Timeout 15000ms exceeded\.\)$/);
  });

  it("fails the run on a scene's second timeout, and still names the one that passed on its second try", async () => {
    const { captureScenes } = await import("./screenshots/release-features.mjs");
    const { scenes, open, shoot, opened } = await timeouts("scene");
    await expect(captureScenes(["slow", "broken", "fine"], scenes, open, shoot)).rejects.toThrow(/^Scene broken: locator\.waitFor: Timeout 15000ms exceeded/);
    expect(opened).toEqual(["slow", "slow", "broken", "broken"]);
    expect(said.mock.calls.at(-1)?.[0]).toMatch(/^Passed only on the second try.*\(1\):\n  slow: /);
    expect(said.mock.calls.at(-1)?.[0]).not.toContain("broken");
  });

  it("warns on the GitHub run for each scene that needed its second try, as one command whatever the error says", async () => {
    const { captureScenes } = await import("./screenshots/release-features.mjs");
    const { errors } = await import("playwright-core");
    const { open, shoot } = scenePages(["no", "no", "no", "no"]);
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      let tries = 0;
      // Every first try of a run times out.
      const slow = { query: "", steps: [], run: async () => {
        if (tries++ % 2 === 0) throw new errors.TimeoutError("100% late\r::error::made up\nCall log:");
        return { selector: ".window" };
      } };
      await captureScenes(["slow"], { slow }, open, shoot);
      expect(logged).not.toHaveBeenCalled();
      vi.stubEnv("GITHUB_ACTIONS", "true");
      await captureScenes(["slow"], { slow }, open, shoot);
      expect(logged.mock.calls).toEqual([["::warning title=Release scene passed only on its second try::slow: timed out (100%25 late%0D::error::made up)"]]);
    } finally {
      logged.mockRestore();
    }
  });

  it("takes a scene again when its page timed out opening", async () => {
    const { captureScene } = await import("./screenshots/release-features.mjs");
    const { errors } = await import("playwright-core");
    const { open: plain, scene, shoot, opened } = scenePages(["no"]);
    let opens = 0;
    const open = async (query: string) => { if (!opens++) throw new errors.TimeoutError("page.goto: Timeout 15000ms exceeded."); return plain(query); };
    await expect(captureScene("late", scene, open, shoot)).resolves.toEqual({ id: "late", page: 0 });
    expect(opened).toHaveLength(1);
  });
});

it("loads the mock page again when the dev server drops the first connection", async () => {
  const { request } = await import("playwright-core");
  const { openMock } = await import("./screenshots/release-features.mjs");
  let asked = 0;
  const server = createServer((req, res) => {
    asked++;
    if (asked === 1) req.socket.resetAndDestroy();
    else res.end("<h1>Mock</h1>");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/dev/mock.html`);
  const api = await request.newContext();
  // A browser stand-in whose requests are Playwright's own, over a real connection.
  type Handler = (route: object) => Promise<void>;
  let answer: Handler | undefined;
  const served: { body: string; csp: string }[] = [];
  const page = {
    setDefaultTimeout() {},
    async route(pattern: string, handler: Handler) { if (pattern.includes("mock.html")) answer = handler; },
    async goto(href: string) {
      await answer?.({
        fetch: (options?: object) => api.fetch(href, options),
        fulfill: async ({ response, headers }: { response: { text(): Promise<string> }; headers: Record<string, string> }) => void served.push({ body: await response.text(), csp: headers["content-security-policy"] }),
      });
    },
    locator: () => ({ async waitFor() {} }),
  };
  const browser = { newContext: async () => ({ newPage: async () => page, async grantPermissions() {}, async close() {} }) };
  try {
    await openMock(browser, url, "default-src 'self'");
    expect(served).toEqual([{ body: "<h1>Mock</h1>", csp: "default-src 'self'" }]);
    expect(asked).toBe(2);
  } finally {
    await api.dispose();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
