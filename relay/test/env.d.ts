declare namespace Cloudflare {
  interface Env {
    ROOMS: DurableObjectNamespace<import("../src/room").Room>;
    CLERK_ISSUER: string;
    CLERK_AUDIENCE: string;
    TEST_JWT_PRIVATE: string;
  }
}
