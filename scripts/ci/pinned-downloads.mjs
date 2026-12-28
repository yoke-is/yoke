#!/usr/bin/env node
// Checks that every file Yoke downloads by a pinned SHA-256 is still served, and is still that file. A
// publisher can replace a release file under the same name; then every new install fails, while Macs that
// already have the file notice nothing.
//
//   node scripts/ci/pinned-downloads.mjs
//
// The pins are read from the code that uses them. Hugging Face gives a large file's SHA-256 without the
// file; anything else (a few MB in all) is downloaded and hashed.
//
// Exit 0 when every file matches, 1 when one is changed, missing or doesn't answer.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TRIES = 3;

function constant(text, name) {
  const value = text.match(new RegExp(`const ${name}: &str\\s*=\\s*"([^"]+)"`))?.[1];
  if (!value) throw new Error(`no constant ${name}`);
  return value;
}

// The `Pinned { name: "…", size: …, sha256: "…" }` values of a Rust file, all under one address. One whose
// name isn't written out there (the speech detector, which the app carries) has no address.
const rust = (address) => (text) =>
  [...text.matchAll(/name: "([^"]+)",\s*size: ([\d_]+),\s*sha256: "([0-9a-f]{64})"/g)].map(([, name, size, sha256]) => ({ url: `${address(text)}/${name}`, size: Number(size.replaceAll("_", "")), sha256 }));

// The `fetch "URL" "$NAME_SHA256"` lines of a shell script, with its variables filled in.
function shell(text) {
  const values = Object.fromEntries([...text.matchAll(/^(\w+)=(\S+)$/gm)].map(([, name, value]) => [name, value]));
  const fill = (s) => s.replace(/\$(\w+)/g, (_, name) => values[name] ?? "");
  return [...text.matchAll(/^fetch "([^"]+)" "([^"]+)"/gm)].map(([, url, sha256]) => ({ url: fill(url), sha256: fill(sha256) }));
}

export const SOURCES = {
  "src-tauri/src/voice/model.rs": rust((t) => constant(t, "ASR_URL")),
  "src-tauri/src/voice/speaker.rs": rust((t) => constant(t, "MODEL_URL")),
  "src-tauri/src/knightwatch_setup.rs": rust((t) => `${constant(t, "RELEASES")}/${constant(t, "TAG")}`),
  "scripts/build-tmux.sh": shell,
};

/** Every pinned download: { file, url, sha256, size? }, `file` being the code that pins it. */
export function pins(read = (file) => readFileSync(join(ROOT, file), "utf8")) {
  return Object.entries(SOURCES).flatMap(([file, find]) => {
    const found = find(read(file));
    if (!found.length) throw new Error(`${file} pins no download this check can read`);
    return found.map((pin) => ({ file, ...pin }));
  });
}

async function served(url, get) {
  const answer = async (options, ok) => {
    const res = await get(url, { ...options, signal: AbortSignal.timeout(120_000) });
    if (!ok(res.status)) throw new Error(`HTTP ${res.status}`);
    return res;
  };
  if (new URL(url).hostname === "huggingface.co") {
    const head = await answer({ method: "HEAD", redirect: "manual" }, (s) => s < 400);
    const sha256 = head.headers.get("x-linked-etag")?.replaceAll('"', "");
    if (/^[0-9a-f]{64}$/.test(sha256 ?? "")) {
      // The hash comes from Hugging Face's listing, so ask for one byte to see that the file itself is served.
      const byte = await answer({ headers: { range: "bytes=0-0" } }, (s) => s === 206);
      await byte.arrayBuffer();
      return { sha256, size: Number(head.headers.get("x-linked-size")) };
    }
  }
  const body = Buffer.from(await (await answer({}, (s) => s === 200)).arrayBuffer());
  return { sha256: createHash("sha256").update(body).digest("hex"), size: body.length };
}

/** What is wrong with one pinned download, or null. An address that doesn't answer is tried again. */
export async function problem(pin, get = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  for (let i = 1; ; i++) {
    try {
      const now = await served(pin.url, get);
      if (now.sha256 !== pin.sha256) return `is now another file: SHA-256 ${now.sha256}, ${now.size} bytes; the pin is ${pin.sha256}${pin.size ? `, ${pin.size} bytes` : ""}`;
      return pin.size && now.size !== pin.size ? `is ${now.size} bytes; the pin is ${pin.size}` : null;
    } catch (e) {
      if (i === TRIES) return `can't be downloaded: ${e.cause?.message ?? e.message}`;
      await wait(i * 10_000);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const results = await Promise.all(pins().map(async (pin) => ({ pin, wrong: await problem(pin) })));
  for (const { pin, wrong } of results) console.log(wrong ? `CHANGED OR MISSING  ${pin.url}\n  ${wrong}\n  pinned in ${pin.file}` : `ok  ${pin.url}`);
  process.exit(results.some((r) => r.wrong) ? 1 : 0);
}
