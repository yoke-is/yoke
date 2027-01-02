import { generateKeyPairSync } from "node:crypto";
import { availableParallelism, loadavg } from "node:os";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { loadedTimeout } from "../scripts/vitest-slot.mjs";

// Each test calls a real Worker and its Durable Objects many times over, so one that takes a
// second alone can pass vitest's 5 s on a slow CI runner. A Mac loaded past its cores gets longer.
const timeout = Math.max(20_000, loadedTimeout(loadavg()[0], availableParallelism()));

// A local keypair stands in for the Clerk instance's signing key.
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
// And a P-256 key for the team's APNs auth key.
const apns = generateKeyPairSync("ec", { namedCurve: "P-256" });

export default defineConfig({
  // In its default place, node_modules/.vite, every worktree that links one shared copy of
  // node_modules would overwrite the same record of the last run's failures and timings.
  cacheDir: ".vite",
  test: { globalSetup: "./scripts/redact-built.mjs", testTimeout: timeout, hookTimeout: timeout },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        // Not in wrangler.toml until its bucket exists.
        r2Buckets: ["VIDEOS"],
        bindings: {
          CREDIT_PURCHASES_MODE: "test",
          SPARKLE_PARTNER_KEY: "spk_test_fake_partner",
          SPARKLE_API_URL: "https://sparkle.test/public/v1",
          // A shorter auth deadline so the timeout test doesn't wait the real 5 s, but long
          // enough that a loaded runner signs in on time: at 300 ms mailbox sockets closed
          // before the client's auth frame.
          AUTH_TIMEOUT_MS: "1500",
          CLERK_ISSUER: "https://clerk.yoke.test",
          CLERK_AUDIENCE: "yoke-desktop-test",
          CLERK_JWT_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
          CLERK_SECRET_KEY: "sk_test_not_a_real_key",
          SIGNUP_MAILBOX_KEY: "test-signup-mailbox-key",
          CLERK_API_URL: "https://api.clerk.test",
          CLERK_DOMAIN_ISSUERS: "https://clerk.yoke.test",
          TEST_JWT_PRIVATE: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          RESEND_API_KEY: "re_test_fake",
          APNS_KEY: apns.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          APNS_KEY_ID: "KEYID12345",
          APNS_TEAM_ID: "TEAMID1234",
          APNS_TOPIC: "is.yoke.ios",
          // What a deploy meter's alarm uses to put up a paused page; tests answer these with a fake.
          CLOUDFLARE_ACCOUNT_ID: "acct123",
          CLOUDFLARE_DEPLOY_TOKEN: "cf_test_token",
          CLOUDFLARE_API_URL: "https://cf.test/client/v4",
          TEST_APNS_PUBLIC: apns.publicKey.export({ type: "spki", format: "pem" }).toString(),
        },
      },
    }),
  ],
});
