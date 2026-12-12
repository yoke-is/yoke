import { SignJWT, importPKCS8 } from "jose";

/** APNs config: the team's auth key (a Worker secret) and its public ids. Unset means no push is sent. */
export interface PushEnv {
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_TOPIC?: string;
}

export type Device = { id: string; token: string; env: string };

/** Apple refuses a provider token older than an hour and one renewed more often than every 20 minutes. */
export const JWT_TTL_MS = 50 * 60 * 1000;

const HOSTS: Record<string, string> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

/** The only words a push carries: the relay holds no room key, so it can't say more. */
export const ALERT = { title: "Yoke", body: "An agent is waiting on you" };

let cached: { keyId: string; at: number; jwt: string } | null = null;

/** The provider token for `env`'s key, made again once it is JWT_TTL_MS old. */
export async function providerToken(env: PushEnv, now = Date.now()): Promise<string> {
  if (cached && cached.keyId === env.APNS_KEY_ID && now - cached.at < JWT_TTL_MS) return cached.jwt;
  const key = await importPKCS8(env.APNS_KEY!, "ES256");
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: env.APNS_KEY_ID! })
    .setIssuer(env.APNS_TEAM_ID!)
    .setIssuedAt(Math.floor(now / 1000))
    .sign(key);
  cached = { keyId: env.APNS_KEY_ID!, at: now, jwt };
  return jwt;
}

/**
 * Sends the "waiting on you" alert to each device, carrying only the room and the `notify` frame's
 * seq; the app reads the frame itself after it catches up. Returns the ids of devices APNs says are
 * gone, for the caller to forget.
 */
export async function pushAll(env: PushEnv, devices: Device[], room: string, seq: number): Promise<string[]> {
  if (!env.APNS_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_TOPIC || !devices.length) return [];
  const jwt = await providerToken(env);
  const body = JSON.stringify({ aps: { alert: ALERT, sound: "default" }, room, seq });
  const gone: string[] = [];
  await Promise.all(
    devices.map(async (d) => {
      const host = HOSTS[d.env];
      if (!host) return;
      try {
        const res = await fetch(`${host}/3/device/${d.token}`, {
          method: "POST",
          headers: {
            authorization: `bearer ${jwt}`,
            "apns-topic": env.APNS_TOPIC!,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "content-type": "application/json",
          },
          body,
        });
        if (res.status === 410) gone.push(d.id);
        else if (res.status === 400) {
          const reason = (await res.json<{ reason?: string }>().catch(() => null))?.reason;
          if (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") gone.push(d.id);
        }
      } catch {
        // APNs unreachable: this alert is lost; the app still catches up from the backlog when opened.
      }
    }),
  );
  return gone;
}
