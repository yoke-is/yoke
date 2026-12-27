import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error: a plain script, with no types
import { collectErrors, noNetwork, retryScreenshots } from "./webBuild.mjs";

const checks = readdirSync("dev").filter((file) => file.endsWith(".check.mjs") && readFileSync(join("dev", file), "utf8").includes("webBuild()"));

let dir: string;
const at = (path: string, seconds: number) => utimesSync(join(dir, path), seconds, seconds);
// A folder with everything the web build reads, all written before the build.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yoke-web-build-age-"));
  for (const folder of ["src/web", "src-tauri", "public", "scripts", "dist-web"]) mkdirSync(join(dir, folder), { recursive: true });
  const read = ["src/web/main.ts", "public/icon.svg", "web.html", "vite.web.config.ts", "vite.config.ts", "scripts/web-bundle-origin.ts", "tsconfig.json", "package.json", "package-lock.json", "src-tauri/agent-names.txt"];
  for (const file of [...read, "dist-web/index.html"]) writeFileSync(join(dir, file), "");
  for (const path of [...read, "src/web", "src", "public"]) at(path, 1000);
  at("dist-web/index.html", 2000);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(...args: string[]) {
  const result = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8", timeout: 20_000 });
  return { status: result.status, output: result.stdout + result.stderr };
}
const helper = ["--input-type=module", "-e", `import { webBuild } from ${JSON.stringify(resolve("dev/webBuild.mjs"))}; console.log(webBuild());`];

describe("noNetwork", () => {
  it("refuses a browser's connection to another host, and says which", async () => {
    const hosts: string[] = [];
    const { server, bypass } = await noNetwork((host: string) => hosts.push(host));
    const answer = await new Promise<string>((done, fail) => {
      const socket = connect(Number(new URL(server).port), "127.0.0.1", () => socket.write("CONNECT app.yoke.is:443 HTTP/1.1\r\nHost: app.yoke.is\r\n\r\n"));
      let said = "";
      socket.on("data", (part) => (said += part)).on("end", () => done(said)).on("error", fail);
    });
    expect([answer.split("\r\n")[0], hosts, bypass]).toEqual(["HTTP/1.1 502 Refused", ["app.yoke.is:443"], "127.0.0.1,localhost"]);
  });
});

describe("collectErrors", () => {
  // Each message and stack as Playwright reports WebKit's console line.
  const message = "/yoke.is/api/projects due to access control checks.";
  const collected = (stack: string, said = message) => {
    const errors: string[] = [];
    collectErrors({ on: (event: string, hear: (error: object) => void) => { if (event === "pageerror") hear({ message: said, stack }); } }, errors);
    return errors;
  };

  it("leaves out a request WebKit wouldn't start because the page is leaving", () => {
    expect(collected("Fetch API cannot load https://yoke.is/api/projects due to access control checks.\n    at unknown (https://app.yoke.is/assets/main.js:1:51)")).toEqual([]);
  });

  it("keeps an answer CORS refuses, and any other error", () => {
    expect(collected("")).toEqual(["/yoke.is/api/projects due to access control checks."]);
    expect(collected("TypeError: x is not a function\n    at a (https://app.yoke.is/assets/main.js:1:51)", "x is not a function")).toEqual(["x is not a function"]);
    expect(collected("Fetch API cannot load https://yoke.is/api/projects.\n    at unknown (:1:14)", "/yoke.is/api/projects.")).toEqual(["/yoke.is/api/projects."]);
  });
});

describe("the web app's browser checks", () => {
  it("covers the six that read the build", () => {
    expect(checks).toEqual(expect.arrayContaining(["webArrival", "webMacBanner", "webPhoneTaps", "webProject", "webShell", "webStart"].map((name) => `${name}.check.mjs`)));
  });

  it.each(checks)("%s stops when src/ changed after the build", (check) => {
    at("src/web/main.ts", 3000);
    const { status, output } = run(resolve("dev", check));
    expect(status).toBe(1);
    expect(output).toBe("dist-web is out of date: src/web/main.ts changed after it was built. Run npm run build:web, then this check again.\n");
  });

  it("stop when there is no build", () => {
    rmSync(join(dir, "dist-web/index.html"));
    const { status, output } = run(...helper);
    expect(status).toBe(1);
    expect(output).toBe("dist-web has no web build. Run npm run build:web, then this check again.\n");
  });

  it.each(["public/icon.svg", "web.html", "vite.web.config.ts", "vite.config.ts", "scripts/web-bundle-origin.ts", "tsconfig.json", "package.json", "package-lock.json", "src-tauri/agent-names.txt"])("stop when %s changed after the build", (file) => {
    at(file, 3000);
    expect(run(...helper)).toMatchObject({ status: 1, output: expect.stringContaining(`${file} changed after it was built`) });
  });

  it("stop when a source file was deleted after the build", () => {
    rmSync(join(dir, "src/web/main.ts"));
    expect(run(...helper)).toMatchObject({ status: 1, output: expect.stringContaining("src/web changed after it was built") });
  });

  it("use a build newer than everything it was made from", () => {
    const { status, output } = run(...helper);
    expect(status).toBe(0);
    expect(output.trim().endsWith("dist-web")).toBe(true);
  });
});

describe("a screenshot", () => {
  const refused = "Protocol error (Page.captureScreenshot): Unable to capture screenshot";
  // A Playwright connection whose calls fail with `errors`, one each, and then work.
  const failing = (...errors: string[]) => {
    const sent: unknown[][] = [];
    const connection = {
      sendMessageToServer: async (...call: unknown[]) => {
        sent.push(call);
        const error = errors.shift();
        if (error) throw new Error(error);
        return "picture";
      },
    };
    retryScreenshots(connection, 0);
    return { send: connection.sendMessageToServer, sent };
  };
  const call = ["page", "screenshot", { type: "png" }, { internal: true }];

  it("is taken again when Chromium could not take it", async () => {
    const { send, sent } = failing(refused, refused);
    expect(await send(...call)).toBe("picture");
    expect(sent).toEqual([call, call, call]);
  });

  it("fails the check when Chromium can't take it three times", async () => {
    const { send, sent } = failing(refused, refused, refused);
    await expect(send(...call)).rejects.toThrow(refused);
    expect(sent).toHaveLength(3);
  });

  it("fails the check at once on any other error", async () => {
    const { send, sent } = failing("Target page, context or browser has been closed");
    await expect(send(...call)).rejects.toThrow("has been closed");
    expect(sent).toHaveLength(1);
  });

  it("is the only call sent again", async () => {
    const { send, sent } = failing(refused);
    await expect(send("page", "click", {}, {})).rejects.toThrow(refused);
    expect(sent).toHaveLength(1);
  });

  it("is tried again in every check: each runs under check-ui.py or imports webBuild.mjs", () => {
    const shooting = readdirSync("dev").filter((file) => file.endsWith(".check.mjs"))
      .map((file) => ({ file, text: readFileSync(join("dev", file), "utf8") })).filter(({ text }) => text.includes(".screenshot("));
    expect(shooting.length).toBeGreaterThan(300);
    // dev/previewChecks.sh runs visualWork.check.mjs, itself under check-ui.py.
    expect(shooting.filter(({ text }) => !/YOKE_MOCK_URL|check-ui\.py|previewChecks\.sh|\.\/webBuild\.mjs/.test(text)).map(({ file }) => file)).toEqual([]);
  });

  it("goes through the connection the pinned Playwright's pages use", () => {
    const { _connection: connection } = chromium as unknown as { _connection: object };
    // Its own method, before this file's import replaced it on this one connection.
    expect(Object.getPrototypeOf(connection)).toHaveProperty("sendMessageToServer");
    expect(Object.hasOwn(connection, "sendMessageToServer")).toBe(true);
  });
});
