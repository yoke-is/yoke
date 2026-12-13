import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { redactSecrets } from "./secretRedaction";
const cases = JSON.parse(readFileSync(new URL("../test-fixtures/secret-redaction.json", import.meta.url), "utf8")) as { name: string; input: string; output: string }[];
describe("outbound redaction", () => {
  for (const c of cases) it(c.name, () => expect(redactSecrets(c.input)).toBe(c.output));
});
