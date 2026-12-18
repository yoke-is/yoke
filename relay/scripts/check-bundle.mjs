// The join page, the preview sign-in page and the shared item sign-in page ship these functions'
// own source to the browser. A bundler helper such as esbuild's __name (keep_names) exists only in
// the Worker, so its presence breaks the page.
import { readFileSync } from "node:fs";

let failed = false;
for (const file of process.argv.slice(2)) {
  const src = readFileSync(file, "utf8");
  for (const name of ["parseInvitePath", "joinPage", "keepFragment", "itemDestinations"]) {
    const body = src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`))?.[0];
    if (!body || /__name|__defProp/.test(body)) {
      console.error(`${file}: ${name} is missing or uses a bundler helper the browser lacks`);
      failed = true;
    } else console.log(`${file}: ${name} is self-contained`);
  }
}
process.exit(failed ? 1 : 0);
