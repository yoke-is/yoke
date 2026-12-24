import { execFileSync } from "node:child_process";

const checkoutVariables = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split(/\s+/);

// A fixture's throwaway commits are never signed. A person's `commit.gpgsign = true` would sign each
// one with their key: about 0.2 s a commit through the one gpg-agent every signer on the Mac shares,
// which on a busy Mac pushed git-heavy tests past their time limit, and a gpg that asks for a
// passphrase would hang them. These go after the caller's own entries, so they win over them too.
const unsigned: [string, string][] = [["commit.gpgsign", "false"], ["tag.gpgsign", "false"]];

/** The `GIT_CONFIG_COUNT` entries `env` holds, in order. */
function configEntries(env: NodeJS.ProcessEnv): [string, string][] {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  const entries: [string, string][] = [];
  for (let i = 0; i < count; i++) entries.push([env[`GIT_CONFIG_KEY_${i}`] ?? "", env[`GIT_CONFIG_VALUE_${i}`] ?? ""]);
  return entries;
}

/** Clear Git's checkout-specific environment before applying fixture overrides, and keep its
 *  commits and tags unsigned. */
export function gitFixtureEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of checkoutVariables) delete env[name];
  Object.assign(env, overrides);
  const entries = [...configEntries(env), ...unsigned];
  for (const name of Object.keys(env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) delete env[name];
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(entries.length);
  return env;
}
