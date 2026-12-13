declare namespace Cloudflare {
  interface Env {
    CREDITS: DurableObjectNamespace<import("../src/credits").CreditAccount>;
    ROOMS: DurableObjectNamespace<import("../src/room").Room>;
    CLERK_ISSUER: string;
    CLERK_AUDIENCE: string;
    TEST_JWT_PRIVATE: string;
    APNS_KEY: string;
    APNS_KEY_ID: string;
    APNS_TEAM_ID: string;
    APNS_TOPIC: string;
    TEST_APNS_PUBLIC: string;
  }
}
