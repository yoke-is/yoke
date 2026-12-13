// The join page ships joinPage's own source to the browser. A bundler helper such as
// esbuild's __name (keep_names) exists only in the Worker, so its presence breaks the page.
import { readFileSync } from "node:fs";

let failed = false;
for (const file of process.argv.slice(2)) {
  const src = readFileSync(file, "utf8");
  const body = src.match(/function joinPage\([\s\S]*?\n\}/)?.[0];
  if (!body || /__name|__defProp/.test(body)) {
    console.error(`${file}: joinPage is missing or uses a bundler helper the browser lacks`);
    failed = true;
  } else console.log(`${file}: joinPage is self-contained`);
}
process.exit(failed ? 1 : 0);
