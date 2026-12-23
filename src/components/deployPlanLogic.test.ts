import { expect, it } from "vitest";
import { sendsLine } from "./deployPlanLogic";

it("says what a deploy sends, a Worker's build included", () => {
  expect(sendsLine({ site: "dist" })).toBe("Publishes dist/. New previews are Permissioned.");
  expect(sendsLine({ site: "" })).toBe("Publishes the project folder. New previews are Permissioned.");
  expect(sendsLine({ site: "apps/api/public", worker: "wrangler.toml" })).toBe("Builds the Worker in wrangler.toml with the project's own wrangler, then publishes it with apps/api/public/. New previews are Permissioned.");
  expect(sendsLine({ site: "", worker: "wrangler.toml" })).toBe("Builds the Worker in wrangler.toml with the project's own wrangler, then publishes it. New previews are Permissioned.");
  expect(sendsLine({ site: "public", without_worker: "wrangler.toml" })).toBe("Publishes public/ without the Worker in wrangler.toml: Yoke's server can't host a project's own Worker yet. New previews are Permissioned.");
  expect(sendsLine({ site: null, refused: "wrangler.toml couldn't be read as a wrangler config." })).toBe("wrangler.toml couldn't be read as a wrangler config.");
  expect(sendsLine({ site: null })).toBe("No site found. Add an index.html, or build into dist, build, out or public.");
});
