import { execFileSync } from "node:child_process";

const checkoutVariables = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split(/\s+/);

/** Clear Git's checkout-specific environment before applying fixture overrides. */
export function gitFixtureEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of checkoutVariables) delete env[name];
  return { ...env, ...overrides };
}
