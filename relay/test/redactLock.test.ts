import { expect, it } from "vitest";
import wasmLock from "../redact-wasm/Cargo.lock?raw";
import appLock from "../../src-tauri/Cargo.lock?raw";

/** Each package a Cargo.lock pins, with every version of it. */
function pinned(lock: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [, name, version] of lock.matchAll(/^\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/gm)) {
    out.set(name, (out.get(name) ?? new Set()).add(version));
  }
  return out;
}

// The server's redactor is the Mac's redact.rs compiled to WebAssembly: a crate at another version
// would match or run differently on one side only, which the golden file sees only where its samples
// differ, and never in how long a match takes.
it("builds the server's redactor with the crates the Mac's redactor uses, at the same versions", () => {
  const app = pinned(appLock);
  const wasm = pinned(wasmLock);
  expect([...wasm.keys()]).toEqual(expect.arrayContaining(["regex", "regex-automata", "regex-syntax", "aho-corasick", "memchr", "unicode-normalization", "tinyvec"]));
  const differ = [...wasm].filter(([name]) => name !== "yoke-redact-wasm").flatMap(([name, versions]) =>
    [...versions].filter((v) => !app.get(name)?.has(v)).map((v) => `${name} ${v} (the app has ${[...(app.get(name) ?? [])].join(", ") || "none"})`));
  expect(differ).toEqual([]);
});
