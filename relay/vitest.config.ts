import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// A local keypair stands in for the Clerk instance's signing key.
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          // A short auth deadline so the timeout test doesn't wait the real 5 s.
          AUTH_TIMEOUT_MS: "300",
          CLERK_ISSUER: "https://clerk.yoke.test",
          CLERK_AUDIENCE: "yoke-desktop-test",
          CLERK_JWT_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
          CLERK_SECRET_KEY: "sk_test_not_a_real_key",
          CLERK_API_URL: "https://api.clerk.test",
          TEST_JWT_PRIVATE: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        },
      },
    }),
  ],
});
