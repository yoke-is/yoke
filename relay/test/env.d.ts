declare namespace Cloudflare {
  interface Env {
    CREDITS: DurableObjectNamespace<import("../src/credits").CreditAccount>;
    PROJECTS: DurableObjectNamespace<import("../src/projects").ProjectServer>;
    ROOMS: DurableObjectNamespace<import("../src/room").Room>;
    DIRECTORY: DurableObjectNamespace<import("../src/mail").Directory>;
    MAILBOX: DurableObjectNamespace<import("../src/mail").Mailbox>;
    DEPLOY_METERS: DurableObjectNamespace<import("../src/deployMeter").DeployMeter>;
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

declare module "*?raw" {
  const text: string;
  export default text;
}
