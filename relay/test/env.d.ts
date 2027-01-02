declare namespace Cloudflare {
  interface Env {
    CREDITS: DurableObjectNamespace<import("../src/credits").CreditAccount>;
    ROOMS: DurableObjectNamespace<import("../src/room").Room>;
    DIRECTORY: DurableObjectNamespace<import("../src/mail").Directory>;
    MAILBOX: DurableObjectNamespace<import("../src/mail").Mailbox>;
    DEPLOY_METERS: DurableObjectNamespace<import("../src/deployMeter").DeployMeter>;
    NODES: DurableObjectNamespace<import("../src/nodes").NodeHub>;
    NODE_DATA: DurableObjectNamespace<import("../src/nodeData").NodeData>;
    COUNTS: DurableObjectNamespace<import("../src/hourCounts").HourCounts>;
    VIDEOS: R2Bucket;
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
