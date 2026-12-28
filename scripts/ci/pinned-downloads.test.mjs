import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pins, problem } from "./pinned-downloads.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const RELEASE = { url: "https://github.com/a/b/releases/download/v1/tool", size: 5, sha256: sha("right") };
const MODEL = { url: "https://huggingface.co/a/b/resolve/c/model.onnx", size: 9, sha256: "a".repeat(64) };
const noWait = async () => {};
// Answers each request with the next of `answers`, and counts them.
const server = (...answers) => {
  const get = async () => { get.asked++; const next = answers.shift(); if (next instanceof Error) throw next; return next; };
  get.asked = 0;
  return get;
};
const listed = (sha256, size = 9) => new Response(null, { status: 302, headers: { "x-linked-etag": `"${sha256}"`, "x-linked-size": String(size) } });

describe("pinned downloads", () => {
  it("reads each pin's whole address from the code", () => {
    const all = pins();
    for (const { url, sha256 } of all) {
      expect(url).toMatch(/^https:\/\/[^$\s]+$/);
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    const names = all.map((p) => p.url.split("/").pop());
    expect(names).toEqual(expect.arrayContaining(["encoder.int8.onnx", "tokens.txt", "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx", "knightwatch-darwin-arm64", "tmux-3.5a.tar.gz", "libevent-2.1.12-stable.tar.gz"]));
  });

  it("covers every SHA-256 pinned in the app and its build scripts", () => {
    const files = execFileSync("git", ["ls-files", "src-tauri/src/*.rs", "scripts/*.sh"], { encoding: "utf8" }).split("\n").filter(Boolean);
    const inCode = files.flatMap((file) => {
      const [code] = readFileSync(file, "utf8").split(/^#\[cfg\(test\)\]\nmod /m);
      return [...code.matchAll(/["=]([0-9a-f]{64})\b/g)].map(([, hash]) => hash);
    });
    // The speech detector, which the app carries instead of downloading.
    const carried = sha(readFileSync("src-tauri/models/silero_vad.onnx"));
    expect(inCode).toContain(carried);
    const checked = pins().map((p) => p.sha256);
    expect(inCode.filter((hash) => hash !== carried && !checked.includes(hash)), "add its file to SOURCES in scripts/ci/pinned-downloads.mjs").toEqual([]);
  });

  it("hashes a file whose server gives no hash", async () => {
    expect(await problem(RELEASE, server(new Response("right")), noWait)).toBeNull();
    const get = server(new Response("wrong"));
    expect(await problem(RELEASE, get, noWait)).toContain("another file");
    expect(get.asked).toBe(1);
  });

  it("takes Hugging Face's hash and size, and one byte of the file", async () => {
    const byte = () => new Response("x", { status: 206 });
    expect(await problem(MODEL, server(listed(MODEL.sha256), byte()), noWait)).toBeNull();
    expect(await problem(MODEL, server(listed("b".repeat(64)), byte()), noWait)).toContain("another file");
    expect(await problem(MODEL, server(listed(MODEL.sha256, 8), byte()), noWait)).toContain("is 8 bytes");
    // Listed, but gone.
    const gone = () => new Response("", { status: 404 });
    expect(await problem(MODEL, server(listed(MODEL.sha256), gone(), listed(MODEL.sha256), gone(), listed(MODEL.sha256), gone()), noWait)).toContain("HTTP 404");
  });

  it("hashes a small Hugging Face file, which is listed under a Git hash", async () => {
    const small = { ...RELEASE, url: "https://huggingface.co/a/b/resolve/c/tokens.txt" };
    expect(await problem(small, server(listed("c".repeat(40), 5), new Response("right")), noWait)).toBeNull();
    expect(await problem(small, server(listed("c".repeat(40), 5), new Response("wrong")), noWait)).toContain("another file");
  });

  it("asks three times before it calls an address dead", async () => {
    expect(await problem(RELEASE, server(new Error("reset"), new Response("", { status: 503 }), new Response("right")), noWait)).toBeNull();
    const dead = server(...Array.from({ length: 4 }, () => new Response("", { status: 404 })));
    expect(await problem(RELEASE, dead, noWait)).toBe("can't be downloaded: HTTP 404");
    expect(dead.asked).toBe(3);
  });
});
