import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it } from "vitest";

let dir;
let dist;
let src;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yoke-web-build-"));
  dist = join(dir, "dist");
  src = join(dir, "src");
  mkdirSync(dist);
  mkdirSync(src);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function check() {
  return spawnSync(process.execPath, ["scripts/check-web-build.mjs", dist, src], { encoding: "utf8" });
}

it("allows approved origins, XML namespaces, and harmless reads", () => {
  writeFileSync(join(dist, "app.js"), 'fetch("https://yoke.is/api/health"); el.setAttribute("xmlns", "http://www.w3.org/2000/svg");');
  writeFileSync(join(src, "app.ts"), "const markup = a.innerHTML;");
  writeFileSync(join(src, "app.test.ts"), 'a.innerHTML = "test fixture";');
  writeFileSync(join(src, "trustedMarkup.ts"), 'new DOMParser().parseFromString(markup, "image/svg+xml");');
  expect(check().status).toBe(0);
});

it("refuses the emoji names without Unicode's notice and license beside them", () => {
  writeFileSync(join(dist, "app.js"), 'const names = ["smiling face with open mouth and cold sweat"];');
  const without = check();
  expect(without.status).toBe(1);
  expect(without.stderr).toContain("NOTICE-unicode.txt");
  expect(without.stderr).toContain("LICENSES/Unicode-3.0.txt");

  writeFileSync(join(dist, "NOTICE-unicode.txt"), "Copyright (c) Unicode, Inc.");
  mkdirSync(join(dist, "LICENSES"));
  writeFileSync(join(dist, "LICENSES/Unicode-3.0.txt"), "UNICODE LICENSE V3");
  expect(check().status).toBe(0);
});

it("refuses a planted external CDN reference and an approved-host lookalike", () => {
  writeFileSync(join(dist, "app.js"), 'const cdn = "https://cdn.example/loader.js"; const outside = `https://yoke.is.evil.example/${path}`;');
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("https://cdn.example");
  expect(result.stderr).toContain("https://yoke.is.evil.example");
});

it("keeps known navigation links out of network APIs and catches relative-origin URLs", () => {
  writeFileSync(join(dist, "app.js"), 'fetch("https://github.com/"); new WebSocket("//cdn.example/socket");');
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("https://github.com");
  expect(result.stderr).toContain("https://cdn.example");
});

it("allows the three sharing destinations for navigation and rejects them as connections", () => {
  const destinations = [
    "https://x.com/intent/tweet",
    "https://www.linkedin.com/feed/?shareActive=true",
    "https://www.facebook.com/post/create",
  ];
  const app = join(dist, "app.js");
  writeFileSync(app, `const destinations = ${JSON.stringify(destinations)};`);
  expect(check().status).toBe(0);

  writeFileSync(app, destinations.map((url) => `fetch(${JSON.stringify(url)});`).join("\n"));
  const result = check();
  expect(result.status).toBe(1);
  for (const url of destinations) expect(result.stderr).toContain(new URL(url).origin);
});

it("refuses a planted insertAdjacentHTML and direct markup assignments", () => {
  writeFileSync(join(src, "app.ts"), 'a.insertAdjacentHTML("beforeend", data); a["innerHTML"] = data; a.setAttribute("srcdoc", data);');
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("DOM markup sink insertAdjacentHTML");
  expect(result.stderr).toContain("DOM markup sink innerHTML");
  expect(result.stderr).toContain("DOM markup sink setAttribute");
});
