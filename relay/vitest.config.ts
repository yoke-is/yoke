import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// A local keypair stands in for the Clerk instance's signing key.
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
// And a P-256 key for the team's APNs auth key.
const apns = generateKeyPairSync("ec", { namedCurve: "P-256" });

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          // A short auth deadline so the timeout test doesn't wait the real 5 s.
          SPARKLE_PARTNER_KEY: "spk_test_fake_partner",
          SPARKLE_API_URL: "https://sparkle.test/public/v1",
          AUTH_TIMEOUT_MS: "300",
          CLERK_ISSUER: "https://clerk.yoke.test",
          CLERK_AUDIENCE: "yoke-desktop-test",
          CLERK_JWT_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
          CLERK_SECRET_KEY: "sk_test_not_a_real_key",
          CLERK_API_URL: "https://api.clerk.test",
          TEST_JWT_PRIVATE: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          APNS_KEY: apns.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          APNS_KEY_ID: "KEYID12345",
          APNS_TEAM_ID: "TEAMID1234",
          APNS_TOPIC: "is.yoke.ios",
          TEST_APNS_PUBLIC: apns.publicKey.export({ type: "spki", format: "pem" }).toString(),
        },
      },
    }),
  ],
});
