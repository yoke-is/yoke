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

/** How long a provider token must live before an APNs refusal may replace it (Apple's floor). */
export const JWT_MIN_MS = 20 * 60 * 1000;
/** How long one APNs request may take. */
export const APNS_TIMEOUT_MS = 10_000;
/** How long APNs keeps trying a phone that is off: a day-old "waiting on you" is still worth seeing. */
export const EXPIRY_S = 24 * 60 * 60;

let cached: { config: string; at: number; jwt: string } | null = null;

/** The provider token for `env`'s key, made again once it is JWT_TTL_MS old or the config changes. */
export async function providerToken(env: PushEnv, now = Date.now()): Promise<string> {
  const config = `${env.APNS_KEY_ID}|${env.APNS_TEAM_ID}|${env.APNS_KEY}`;
  if (cached && cached.config === config && now - cached.at < JWT_TTL_MS) return cached.jwt;
  const key = await importPKCS8(env.APNS_KEY!, "ES256");
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: env.APNS_KEY_ID! })
    .setIssuer(env.APNS_TEAM_ID!)
    .setIssuedAt(Math.floor(now / 1000))
    .sign(key);
  cached = { config, at: now, jwt };
  return jwt;
}

/** APNs refused the provider token: make a new one next time, unless this one is too young to replace. */
export function refuseToken(jwt: string, now = Date.now()) {
  if (cached?.jwt === jwt && now - cached.at >= JWT_MIN_MS) cached = null;
}

const GONE = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);
const BAD_TOKEN = new Set(["ExpiredProviderToken", "InvalidProviderToken"]);

/**
 * Sends the "waiting on you" alert to each device, carrying only the room and the `notify` frame's
 * seq; the app reads the frame itself after it catches up. Alerts for one room replace each other
 * on the phone. Returns the ids of devices APNs says are gone, for the caller to forget.
 */
export async function pushAll(env: PushEnv, devices: Device[], room: string, seq: number, now = Date.now()): Promise<string[]> {
  if (!env.APNS_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_TOPIC || !devices.length) return [];
  const jwt = await providerToken(env, now);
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
            "apns-collapse-id": room,
            "apns-expiration": String(Math.floor(now / 1000) + EXPIRY_S),
            "content-type": "application/json",
          },
          body,
          signal: AbortSignal.timeout(APNS_TIMEOUT_MS),
        });
        if (res.ok) return void (await res.body?.cancel());
        const reason = (await res.json<{ reason?: string }>().catch(() => null))?.reason ?? "";
        if (res.status === 410 || (res.status === 400 && GONE.has(reason))) gone.push(d.id);
        else {
          if (res.status === 403 && BAD_TOKEN.has(reason)) refuseToken(jwt, now);
          console.warn(`apns: device ${d.id} refused with ${res.status} ${reason}`);
        }
      } catch (e) {
        // Unreachable or too slow: this alert is lost; the app still catches up from the backlog when opened.
        console.warn(`apns: device ${d.id} not reached: ${e instanceof Error ? e.name : "error"}`);
      }
    }),
  );
  return gone;
}
